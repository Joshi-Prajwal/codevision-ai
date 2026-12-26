"use client";

import { FinalReport } from "./FinalReport";
import { StoredReportView } from "./StoredReportView";

/**
 * Live: the report built from the database (StoredReportView). Mock mode keeps the prototype's report; `?view=stored` shows the
 * stored-data report there too, with sample data (a mock switch like `?state=`).
 */
export function ReportRoute({ repoId, autoPrint, view }: { repoId: string; autoPrint: boolean; view?: string }) {
  return LIVE || view === "stored" ? <StoredReportView repoId={repoId} /> : <FinalReport repoId={repoId} autoPrint={autoPrint} />;
}
