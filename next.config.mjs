/** @type {import('next').NextConfig} */
const nextConfig = {
  // Tally became Payables & Receivables, which became Bought & Sold - keep
  // old bookmarks working.
  redirects() {
    return [
      { source: "/tally", destination: "/bought-sold", permanent: false },
      { source: "/payables-receivables", destination: "/bought-sold", permanent: false },
    ];
  },
};

export default nextConfig;
