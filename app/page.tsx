import type { Metadata } from "next";
import { OperationsDashboard } from "./components/operations-dashboard";

export const metadata: Metadata = {
  title: "Market Operations Console",
  description: "Collector health and market-data operations dashboard.",
};

export default function Page() {
  return <OperationsDashboard />;
}
