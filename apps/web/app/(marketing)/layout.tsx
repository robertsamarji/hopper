import { MarketingFooter } from "@/components/marketing/marketing-footer";
import { MarketingHeader } from "@/components/marketing/marketing-header";

interface MarketingLayoutProps {
  children: React.ReactNode;
}

const MarketingLayout = ({ children }: Readonly<MarketingLayoutProps>) => (
  <div className="bg-background text-foreground flex min-h-svh flex-col">
    <MarketingHeader />
    <div className="flex-1">{children}</div>
    <MarketingFooter />
  </div>
);

export default MarketingLayout;
