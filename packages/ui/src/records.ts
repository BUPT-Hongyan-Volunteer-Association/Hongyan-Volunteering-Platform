export interface SummaryRecord {
  to?: import('vue-router').RouteLocationRaw;
  id: string;
  title: string;
  status: string;
  context?: string;
  summary: string;
  date: string;
  dateLabel?: string;
  unread?: boolean;
}
