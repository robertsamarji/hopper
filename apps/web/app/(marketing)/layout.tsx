interface MarketingLayoutProps {
  children: React.ReactNode;
}

const MarketingLayout = ({ children }: Readonly<MarketingLayoutProps>) => (
  <div className="flex min-h-svh flex-col">{children}</div>
);

export default MarketingLayout;
