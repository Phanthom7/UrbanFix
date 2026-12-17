import type { NextConfig } from 'next';

/**
 * The new app lives under /app so it can run beside the Express server
 * instead of replacing it. Express keeps every path it already owns; Next
 * owns this prefix and nothing else.
 *
 * basePath is inlined into the client bundle at build time, so moving the
 * prefix later means a rebuild, not a config toggle at runtime. That is fine:
 * the prefix is a migration boundary, not a feature flag.
 */
const nextConfig: NextConfig = {
  basePath: '/app',
  reactStrictMode: true,
  poweredByHeader: false,

  async headers() {
    return [
      {
        source: '/:path*',
        headers: [
          { key: 'X-Content-Type-Options', value: 'nosniff' },
          { key: 'Referrer-Policy', value: 'strict-origin-when-cross-origin' },
          { key: 'X-Frame-Options', value: 'DENY' },
        ],
      },
    ];
  },
};

export default nextConfig;
