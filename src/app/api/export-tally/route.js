import { NextResponse } from "next/server";
import { getApps, initializeApp, cert } from "firebase-admin/app";
import { getFirestore, Timestamp } from "firebase-admin/firestore";
import { getAuth } from "firebase-admin/auth";
import { toShopDateString, shopDayStart, normalizePhoneNumber } from "@/lib/format";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// This app is deployed on Vercel, not a GCP-hosted runtime, so bare
// initializeApp() (Application Default Credentials) has no metadata server
// to resolve against and fails in production. Uses the same service
// account already provisioned as GOOGLE_CLOUD_PROJECT_ID/
// GOOGLE_CLOUD_CLIENT_EMAIL/GOOGLE_CLOUD_PRIVATE_KEY in both Preview and
// Production on Vercel (confirmed via `vercel env ls`) - provisioned
// already, just never wired to any code until now. Private keys stored in
// env vars typically have their newlines escaped as literal "\n"
// sequences, hence the .replace() below.
function getAdminApp() {
  if (getApps().length) return getApps()[0];
  return initializeApp({
    credential: cert({
      projectId: process.env.GOOGLE_CLOUD_PROJECT_ID,
      clientEmail: process.env.GOOGLE_CLOUD_CLIENT_EMAIL,
      privateKey: (process.env.GOOGLE_CLOUD_PRIVATE_KEY || "").replace(/\\n/g, "\n"),
    }),
  });
}

function escapeXml(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

// IST calendar date, not the server's - Vercel runs in UTC, which would
// date a sale made before 05:30 IST to the previous day.
function formatTallyDate(timestamp) {
  return toShopDateString(timestamp.toDate()).replace(/-/g, "");
}

const DAY_MS = 24 * 60 * 60 * 1000;
const CASH_LEDGER = "Cash";
const UPI_LEDGER = "UPI/GPay Clearing";
const SALES_LEDGER = "Sales Account";

// Normalized phone, so a customer saved before numbers were normalized
// ("98765 43210") and their newer sales ("9876543210") land on one ledger.
function customerLedgerName(customer) {
  const phone = normalizePhoneNumber(customer?.phoneNumber);
  return `${customer?.name || "Unknown Customer"} (${phone || "no-phone"})`;
}

// Splits one POS sale into its distinct debit "components" - a mixed
// cash+credit sale genuinely has two debit legs in our own books (Cash +
// Sundry Debtors), which Tally's simple 2-ledger-per-voucher import format
// can't hold in a single voucher. Emitting one small Sales voucher per
// component (both crediting Sales Account) keeps every voucher exactly
// 2-ledger, keeps the totals reconciling, and loses nothing.
function debitComponentsForTransaction(tx) {
  const payment = tx.payment || {};
  const components = [];

  if (payment.mode === "cash") {
    components.push({ ledgerName: CASH_LEDGER, amount: tx.grandTotal });
  } else if (payment.mode === "gpay") {
    components.push({ ledgerName: UPI_LEDGER, amount: tx.grandTotal });
  } else if (payment.mode === "credit") {
    const receivedNow = Number(payment.amountReceived || 0);
    const credit = Number(payment.creditAmount || 0);
    if (receivedNow > 0) components.push({ ledgerName: CASH_LEDGER, amount: receivedNow });
    if (credit > 0) {
      components.push({ ledgerName: customerLedgerName(tx.customer), amount: credit, isCustomerLedger: true });
    }
  }

  return components.filter((c) => c.amount > 0);
}

// A return's refund, split the same credit-first way commitReturnToFirestore
// (src/app/transactions/page.js) posted it: the part that reduced the
// customer's Udhaar credits their ledger, the rest left the till as cash
// (or UPI, for a UPI sale). Newer return docs store that split; older ones
// get it from replaying credit-first across all returns against the same
// sale in order (see legacyRefundSplits).
function creditComponentsForReturn(ret, split) {
  const components = [];
  if (split.creditReduction > 0) {
    components.push({ ledgerName: customerLedgerName(split.customer), amount: split.creditReduction, isCustomerLedger: true });
  }
  if (split.cashOrGpayRefund > 0) {
    components.push({ ledgerName: split.originalPaymentMode === "gpay" ? UPI_LEDGER : CASH_LEDGER, amount: split.cashOrGpayRefund });
  }
  return components;
}

// Sales: party Dr / Sales Account Cr. Credit Note (a return): Sales
// Account Dr / party Cr. Tally XML signs debits negative.
function buildVoucherXml({ voucherType, date, voucherNumber, component }) {
  const amount = Math.round(component.amount * 100) / 100;
  const isSale = voucherType === "Sales";
  const partyEntry = `
        <ALLLEDGERENTRIES.LIST>
          <LEDGERNAME>${escapeXml(component.ledgerName)}</LEDGERNAME>
          <ISDEEMEDPOSITIVE>${isSale ? "Yes" : "No"}</ISDEEMEDPOSITIVE>
          <AMOUNT>${isSale ? "-" : ""}${amount}</AMOUNT>
        </ALLLEDGERENTRIES.LIST>`;
  const salesEntry = `
        <ALLLEDGERENTRIES.LIST>
          <LEDGERNAME>${SALES_LEDGER}</LEDGERNAME>
          <ISDEEMEDPOSITIVE>${isSale ? "No" : "Yes"}</ISDEEMEDPOSITIVE>
          <AMOUNT>${isSale ? "" : "-"}${amount}</AMOUNT>
        </ALLLEDGERENTRIES.LIST>`;
  return `
    <TALLYMESSAGE xmlns:UDF="TallyUDF">
      <VOUCHER VCHTYPE="${voucherType}" ACTION="Create">
        <DATE>${date}</DATE>
        <VOUCHERTYPENAME>${voucherType}</VOUCHERTYPENAME>
        <VOUCHERNUMBER>${escapeXml(voucherNumber)}</VOUCHERNUMBER>
        <PARTYLEDGERNAME>${escapeXml(component.ledgerName)}</PARTYLEDGERNAME>${isSale ? partyEntry + salesEntry : salesEntry + partyEntry}
      </VOUCHER>
    </TALLYMESSAGE>`;
}

// Ledger masters the vouchers reference, created ahead of them so the
// import doesn't fail on a customer ledger that doesn't exist in Tally
// yet. Tally has no upsert: a ledger that already exists reports an
// "already exists" error for that one master and the import carries on.
function buildLedgerMasterXml(name, parent) {
  return `
    <TALLYMESSAGE xmlns:UDF="TallyUDF">
      <LEDGER NAME="${escapeXml(name)}" ACTION="Create">
        <NAME.LIST><NAME>${escapeXml(name)}</NAME></NAME.LIST>
        <PARENT>${escapeXml(parent)}</PARENT>
      </LEDGER>
    </TALLYMESSAGE>`;
}

function buildTallyXml(transactions, returns, splitsByReturnId) {
  const vouchers = [];
  const customerLedgers = new Set();

  for (const tx of transactions) {
    debitComponentsForTransaction(tx).forEach((component, i) => {
      if (component.isCustomerLedger) customerLedgers.add(component.ledgerName);
      vouchers.push(
        buildVoucherXml({ voucherType: "Sales", date: formatTallyDate(tx.createdAt), voucherNumber: `${tx.id}${i === 0 ? "" : `-${i + 1}`}`, component })
      );
    });
  }
  for (const ret of returns) {
    const split = splitsByReturnId.get(ret.id);
    if (!split) continue;
    creditComponentsForReturn(ret, split).forEach((component, i) => {
      if (component.isCustomerLedger) customerLedgers.add(component.ledgerName);
      vouchers.push(
        buildVoucherXml({ voucherType: "Credit Note", date: formatTallyDate(ret.createdAt), voucherNumber: `RET-${ret.id}${i === 0 ? "" : `-${i + 1}`}`, component })
      );
    });
  }

  const masters = [
    buildLedgerMasterXml(SALES_LEDGER, "Sales Accounts"),
    buildLedgerMasterXml(UPI_LEDGER, "Bank Accounts"),
    ...[...customerLedgers].map((name) => buildLedgerMasterXml(name, "Sundry Debtors")),
  ];
  const messages = [...masters, ...vouchers];
  return `<ENVELOPE>
  <HEADER><TALLYREQUEST>Import Data</TALLYREQUEST></HEADER>
  <BODY>
    <IMPORTDATA>
      <REQUESTDESC><REPORTNAME>Vouchers</REPORTNAME></REQUESTDESC>
      <REQUESTDATA>${messages.join("")}
      </REQUESTDATA>
    </IMPORTDATA>
  </BODY>
</ENVELOPE>`;
}

// returnId -> { creditReduction, cashOrGpayRefund, originalPaymentMode, customer }.
async function resolveRefundSplits(db, returns) {
  const splits = new Map();
  const legacyByTxId = new Map();
  for (const ret of returns) {
    if (ret.creditReduction != null && ret.cashOrGpayRefund != null) {
      splits.set(ret.id, {
        creditReduction: ret.creditReduction,
        cashOrGpayRefund: ret.cashOrGpayRefund,
        originalPaymentMode: ret.originalPaymentMode,
        customer: ret.customer,
      });
    } else if (ret.originalTransactionId) {
      legacyByTxId.set(ret.originalTransactionId, true);
    }
  }

  // Older return docs don't store the split - replay credit-first across
  // every return against the same sale (including ones before this export
  // window, which used up part of the sale's credit).
  for (const txId of legacyByTxId.keys()) {
    const [txSnap, allReturnsSnap] = await Promise.all([
      db.collection("transactions").doc(txId).get(),
      db.collection("returns").where("originalTransactionId", "==", txId).get(),
    ]);
    if (!txSnap.exists) continue;
    const tx = txSnap.data();
    const originalCredit = round2(tx.payment?.creditAmount || 0);
    let creditReversed = 0;
    const ordered = allReturnsSnap.docs
      .map((d) => ({ id: d.id, ...d.data() }))
      .sort((a, b) => (a.createdAt?.toMillis?.() || 0) - (b.createdAt?.toMillis?.() || 0));
    for (const ret of ordered) {
      const refund = round2(ret.refundAmount || 0);
      const creditReduction = ret.creditReduction ?? round2(Math.min(refund, Math.max(originalCredit - creditReversed, 0)));
      creditReversed = round2(creditReversed + creditReduction);
      if (!splits.has(ret.id)) {
        splits.set(ret.id, {
          creditReduction,
          cashOrGpayRefund: ret.cashOrGpayRefund ?? round2(refund - creditReduction),
          originalPaymentMode: tx.payment?.mode,
          customer: tx.customer,
        });
      }
    }
  }
  return splits;
}

function round2(value) {
  return Math.round(Number(value || 0) * 100) / 100;
}

export async function GET(request) {
  const authHeader = request.headers.get("authorization") || "";
  const idToken = authHeader.replace(/^Bearer\s+/i, "");
  if (!idToken) {
    return NextResponse.json({ error: "Unauthorized." }, { status: 401 });
  }

  const adminApp = getAdminApp();

  let decoded;
  try {
    decoded = await getAuth(adminApp).verifyIdToken(idToken);
  } catch (error) {
    console.error("Tally export - invalid token: ", error);
    return NextResponse.json({ error: "Unauthorized." }, { status: 401 });
  }

  // Same staff allowlist firestore.rules enforces (users/{uid}, not marked
  // inactive) - the Admin SDK bypasses rules, so it has to be checked here.
  try {
    const userSnap = await getFirestore(adminApp).collection("users").doc(decoded.uid).get();
    if (!userSnap.exists || userSnap.data().active === false) {
      return NextResponse.json({ error: "Forbidden." }, { status: 403 });
    }
  } catch (error) {
    console.error("Tally export - access check failed: ", error);
    return NextResponse.json({ error: "Failed to export - try again." }, { status: 500 });
  }

  const { searchParams } = new URL(request.url);
  const todayStr = toShopDateString(new Date());
  const from = searchParams.get("from") || todayStr;
  const to = searchParams.get("to") || todayStr;

  if (!/^\d{4}-\d{2}-\d{2}$/.test(from) || !/^\d{4}-\d{2}-\d{2}$/.test(to)) {
    return NextResponse.json({ error: "from/to must be YYYY-MM-DD." }, { status: 400 });
  }

  try {
    const db = getFirestore(adminApp);
    // IST day boundaries - new Date("YYYY-MM-DDT00:00:00") would be UTC
    // midnight on Vercel, 05:30 IST.
    const fromTs = Timestamp.fromDate(shopDayStart(from));
    const toTs = Timestamp.fromDate(new Date(shopDayStart(to).getTime() + DAY_MS));

    const [txSnapshot, returnSnapshot] = await Promise.all([
      db.collection("transactions").where("createdAt", ">=", fromTs).where("createdAt", "<", toTs).orderBy("createdAt", "asc").get(),
      db.collection("returns").where("createdAt", ">=", fromTs).where("createdAt", "<", toTs).orderBy("createdAt", "asc").get(),
    ]);

    const transactions = txSnapshot.docs.map((d) => ({ id: d.id, ...d.data() }));
    const returns = returnSnapshot.docs.map((d) => ({ id: d.id, ...d.data() }));
    const splitsByReturnId = await resolveRefundSplits(db, returns);
    const xml = buildTallyXml(transactions, returns, splitsByReturnId);

    return new NextResponse(xml, {
      headers: {
        "Content-Type": "text/xml; charset=utf-8",
        "Content-Disposition": `attachment; filename="tally-export-${from}_to_${to}.xml"`,
      },
    });
  } catch (error) {
    console.error("Tally export failed: ", error);
    return NextResponse.json({ error: "Failed to export - try again." }, { status: 500 });
  }
}
