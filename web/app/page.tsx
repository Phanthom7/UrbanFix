import { BoundaryCheck } from './boundary-check';

export default function Page(): React.ReactElement {
  return (
    <main>
      <p className="eyebrow">UrbanFix · back office</p>
      <h1>Two systems, one site</h1>
      <p className="lede">
        This page is served by Next.js under <code>/app</code>. Everything outside that prefix is
        still served by the Express app that has always served it. Neither one replaced the other,
        which is the point: the migration happens a phase at a time, with both live.
      </p>

      <section className="card">
        <h2>Compatibility boundary</h2>
        <ul className="rows">
          <li>
            <span>This page</span>
            <span>Next.js, basePath /app</span>
          </li>
          <li>
            <span>
              <code>/api/legacy/invoices</code> from the browser
            </span>
            <BoundaryCheck />
          </li>
          <li>
            <span>Everything outside /app</span>
            <span>Express, unchanged</span>
          </li>
        </ul>
      </section>

      <section className="card">
        <h2>Platform foundation, phase 1</h2>
        <ul className="rows">
          <li>
            <span>Tenant isolation</span>
            <span className="ok">repository base, cross-tenant test green</span>
          </li>
          <li>
            <span>Authorization</span>
            <span className="ok">role matrix, three tax scopes separated</span>
          </li>
          <li>
            <span>Errors, logging, config</span>
            <span className="ok">in place</span>
          </li>
          <li>
            <span>Receipt engine</span>
            <span className="ok">untouched, 12 tests still green</span>
          </li>
          <li>
            <span>Staging project</span>
            <span className="pending">not created</span>
          </li>
          <li>
            <span>Integration tests</span>
            <span className="pending">waiting on staging</span>
          </li>
        </ul>
      </section>

      <footer>
        Nothing here is a product surface yet. The contractor back office is built from phase 2
        onward, on top of this. See <code>docs/SYSTEM-DESIGN.md</code>.
      </footer>
    </main>
  );
}
