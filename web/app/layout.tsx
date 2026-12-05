import type { Metadata } from 'next';
import './globals.css';

export const metadata: Metadata = {
  title: 'walletstream',
  description: 'Event-sourced wallet console',
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
