// SalesPanel — money for one event. Reachable only with event.view_sales;
// the endpoint refuses everyone else, so this is not a hidden-by-CSS view.
import { useQuery } from '@tanstack/react-query';
import { orgDashboardApi } from '@/lib/api/endpoints';
import { DataState, ListSkeleton, StatTile } from '@/ui';

const inr = (n) => `₹${Number(n || 0).toLocaleString('en-IN', { maximumFractionDigits: 0 })}`;

export default function SalesPanel({ eventId }) {
  const query = useQuery({ queryKey: ['events', eventId, 'sales'], queryFn: () => orgDashboardApi.sales(eventId), staleTime: 30_000 });
  return (
    <DataState query={query} skeleton={<ListSkeleton rows={4} height={60} />}>
      {(s) => (
        <div className="fx-stack" style={{ '--fx-gap': '24px' }}>
          <div className="fx-grid fx-grid--stats">
            <StatTile label="Gross revenue" value={inr(s.gross_revenue)} />
            <StatTile label="Tickets sold" value={s.tickets_sold} hint={s.capacity ? `of ${s.capacity}` : undefined} />
            <StatTile label="Paid orders" value={s.orders_paid} />
            <StatTile label="Refunded" value={inr(s.refunded_amount)} />
          </div>
          <table className="fx-table">
            <thead><tr><th>Tier</th><th>Price</th><th>Sold</th><th>Revenue</th></tr></thead>
            <tbody>
              {s.tiers.map((t) => (
                <tr key={t.id}>
                  <td className="fx-cell-main">{t.name}</td>
                  <td data-label="Price">{inr(t.price)}</td>
                  <td data-label="Sold">{t.sold} / {t.capacity}</td>
                  <td data-label="Revenue">{inr(t.revenue)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </DataState>
  );
}
