/** @type {import('next').NextConfig} */
const nextConfig = {
  // The Tally page became Payables & Receivables - keep old bookmarks working.
  redirects() {
    return [{ source: "/tally", destination: "/payables-receivables", permanent: false }];
  },
};

export default nextConfig;
