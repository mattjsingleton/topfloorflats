<script lang="ts">
  let { data } = $props();

  const gbp = new Intl.NumberFormat("en-GB", { style: "currency", currency: "GBP", maximumFractionDigits: 0 });
  const floorName: Record<string, string> = {
    lower_ground: "Lower ground",
    ground: "Ground floor",
    first: "1st floor",
    second: "2nd floor",
    third: "3rd floor",
    fourth: "4th floor",
    fifth_plus: "5th floor+",
  };

  function badge(l: (typeof data.listings)[number]) {
    if (l.epc_top === 1) return { text: "Top floor · confirmed by EPC", cls: "sure" };
    if (l.top_prob >= 0.9) return { text: "Top floor", cls: "sure" };
    return { text: `Probably top floor · ${Math.round(l.top_prob * 100)}%`, cls: "likely" };
  }
</script>

<header>
  <h1>Top Floor Flats</h1>
  <p>Flats for sale with nobody living above you. We read each agent's listing and floorplan to work out the floor, then link you straight to the agent.</p>
</header>

<form method="get" class="filters">
  <label>
    Area
    <select name="area">
      <option value="">All</option>
      {#each data.areas as a}<option value={a} selected={a === data.filters.area}>{a}</option>{/each}
    </select>
  </label>
  <label>
    Max price
    <select name="max">
      <option value="">Any</option>
      {#each [200000, 250000, 300000, 350000, 400000, 500000] as p}
        <option value={p} selected={p === data.filters.maxPrice}>{gbp.format(p)}</option>
      {/each}
    </select>
  </label>
  <label>
    Bedrooms
    <select name="beds">
      {#each [0, 1, 2, 3] as b}<option value={b} selected={b === data.filters.beds}>{b === 0 ? "Any" : `${b}+`}</option>{/each}
    </select>
  </label>
  <label class="check"><input type="checkbox" name="sure" value="1" checked={data.filters.sure} /> Only certain ones</label>
  <button>Show flats</button>
</form>

{#if data.listings.length === 0}
  <p class="empty">No top-floor flats match yet. The crawler checks agents every morning.</p>
{:else}
  <p class="count">{data.listings.length} top-floor flat{data.listings.length === 1 ? "" : "s"}</p>
  <ul class="list">
    {#each data.listings as l (l.id)}
      {@const b = badge(l)}
      <li>
        <a href={l.url} rel="noopener" target="_blank">
          <div class="row">
            <strong class="price">{l.price ? gbp.format(l.price) : "Price on request"}</strong>
            <span class="badge {b.cls}">{b.text}</span>
          </div>
          <div class="addr">{l.address ?? l.title}</div>
          <div class="meta">
            {l.bedrooms != null ? `${l.bedrooms === 0 ? "Studio" : `${l.bedrooms} bed`}` : ""}
            {l.floor_label && floorName[l.floor_label] ? ` · ${floorName[l.floor_label]}` : ""}
            · {l.agent}
          </div>
        </a>
      </li>
    {/each}
  </ul>
{/if}

<footer>
  <p>Listings belong to the agents. Every result links to the agent's own page. <a href="https://topfloorflats-crawler.matthew-298.workers.dev/bot">About our crawler</a></p>
</footer>

<style>
  :global(body) {
    margin: 0;
    font-family: ui-sans-serif, system-ui, -apple-system, "Segoe UI", sans-serif;
    background: #f6f4ef;
    color: #1d1d1b;
  }
  header, .filters, .list, .count, .empty, footer { max-width: 46rem; margin-inline: auto; padding-inline: 1.25rem; }
  header { padding-top: 3rem; }
  h1 { font-size: 2.2rem; margin: 0 0 0.5rem; letter-spacing: -0.02em; }
  header p { color: #55534e; margin: 0 0 1.5rem; line-height: 1.5; }
  .filters { display: flex; flex-wrap: wrap; gap: 0.75rem; align-items: end; }
  .filters label { display: flex; flex-direction: column; font-size: 0.8rem; color: #55534e; gap: 0.25rem; }
  .filters .check { flex-direction: row; align-items: center; gap: 0.4rem; padding-bottom: 0.5rem; }
  select, button { font: inherit; padding: 0.45rem 0.6rem; border: 1px solid #cfcac0; border-radius: 6px; background: white; }
  button { background: #1d1d1b; color: white; border-color: #1d1d1b; cursor: pointer; }
  .count { color: #55534e; margin-top: 1.5rem; }
  .list { list-style: none; display: grid; gap: 0.6rem; margin-top: 0.5rem; margin-bottom: 0; }
  .list a { display: block; background: white; border: 1px solid #e4dfd5; border-radius: 10px; padding: 0.9rem 1rem; color: inherit; text-decoration: none; }
  .list a:hover { border-color: #1d1d1b; }
  .row { display: flex; justify-content: space-between; gap: 1rem; align-items: baseline; flex-wrap: wrap; }
  .price { font-size: 1.15rem; }
  .badge { font-size: 0.75rem; padding: 0.15rem 0.5rem; border-radius: 999px; }
  .badge.sure { background: #dcefdc; color: #1f5a24; }
  .badge.likely { background: #f6ecd2; color: #6b4e0c; }
  .addr { margin-top: 0.25rem; }
  .meta { color: #6d6a63; font-size: 0.85rem; margin-top: 0.2rem; }
  .empty { margin-top: 2rem; color: #55534e; }
  footer { color: #8a867d; font-size: 0.8rem; padding-block: 2.5rem; }
  footer a { color: inherit; }
</style>
