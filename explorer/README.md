# Bluesky MeritRank Explorer

Place the Bluesky sample at `mutuals.csv` in the repository root. Build the viewer
with Rust, Python 3, and the matching `wasm-bindgen` CLI.

```sh
rustup target add wasm32-unknown-unknown
cargo install wasm-bindgen-cli --version 0.2.114 --locked
python3 explorer/build.py
```

Open `target/explorer/index.html` directly in a modern browser. To serve the same
viewer locally, run `python3 -m http.server 8000 --bind 127.0.0.1 --directory target/explorer`
and open `http://127.0.0.1:8000`. Use `--csv` or `--output` to choose another input
or output path.

Use **Load CSV** in the viewer to switch to a local dataset with the same two
columns. The CSV stays in the browser. **Reset experiment** uses the active
dataset. Refreshing the page reloads the dataset embedded in that HTML file.
An export embeds the active dataset as a binary stream of unsigned
variable-length integers. Each source group stores source and target ID
deltas, and base64 carries those bytes inside the standalone HTML.

Each `node_id_a,node_id_b` row represents a mutual follow. The importer loads
both directions with weight 1. MeritRank walks can pass through any account in
the sample. The graph shows only the selected ego and its highest-scoring peers.
Use the account ID field, a peer in the ranking, or a ball in the graph to switch ego.
Drag the graph to pan and use the mouse wheel or zoom buttons to zoom.

The Ranked peers slider updates the graph without recalculating scores. Apply
settings to rerun MeritRank with the supplied alpha and walk count. Alpha is the
probability of continuing a walk at each step and defaults to 0.3. A fixed seed makes repeated
calculations with the same settings reproducible.

The explorer opens on **Sybil experiment** with **More gateway connections**
selected. The baseline uses the original dataset and starts with ego `1` and
gateway `11992` for the supplied sample. Enter another original account ID or
click **Select random ego** to change the experiment ego. By default, other egos use their
lowest-ID mutual contact as gateway. Compare 3, 30, and 300 simulated accounts.
With fixed gateway connections, all additions
after the first trio stay inside the sybil cluster. The expanded setup gives
each sybil its own connection to the gateway. Both setups keep the ego and
MeritRank settings fixed across the sweep.

The experiment compares raw MeritRank scores and ranks before and after each
condition. Its cluster metric counts each ego walk once if it reaches any
sybil. The comparison keeps the original top peers in the same row order and
appends new top-20 accounts. The experiment runs separately from the sybils
you add in the other tabs. Right-click or long-press an account in the
diagram or comparison table to add sybils to it. Manual additions belong to
the selected ego, gateway, connection preset, and cluster size. Expand a parent’s
row to see all its sybils, including unscored accounts. Rows also expand
when you add sybils to them. **Clear manual
sybils** restores that scenario’s preset cluster. **Reset experiment**
restores the starting ego, gateway, connection preset, cluster size, and
MeritRank settings, and clears all manual experiment sybils. Use **Set as
gateway** in an original account’s menu to choose a different gateway. The
diagram shows an indirect gateway with a dashed connection to the ego.

The explorer displays the same 100 percentile buckets as the MeritRank service.
Each ego's buckets are computed from all positive scores in their MeritRank
results. The peer slider only changes which accounts are displayed. An
unscored account is in bucket 0, and a score on a bucket boundary stays in the
lower bucket.

The **Reciprocity** view plots the peer’s percentile for you horizontally
and your percentile for that peer vertically, as in Tentura’s Rating screen. It runs MeritRank
with each peer as ego, using the same alpha and walk count. The plot fills in
as percentiles arrive, keeping each peer in place until its new position is
ready. Both axes run from 0 to 100 and split at 50.

- **My friends** are at or above 50 in both directions.
- **My fans** rate you at or above 50 and fall below 50 from your perspective.
- **My idols** are at or above 50 from your perspective and rate you below 50.
- **My acquaintances** are below 50 in both directions.

The same account ID generates the same mirrored identicon in both views and
the peer ranking. A handshake badge identifies a direct mutual follow with the
current ego. Sybil accounts show a robot face with their parent’s identicon as a badge.

Right-click or long-press an account in either plot or the peer ranking and
choose **Add sybils**. Each action adds three accounts with mutual connections
to their parent and to one another. Their names use the parent's name and a
numbered `-sybil` suffix. Sybils can become ego and can be parents themselves.
Use **Remove all sybils** to restore the original graph. If the current ego is
a sybil, the explorer switches to its first ancestor from the dataset.

**Random ego** switches to a different account chosen from the dataset and
any simulated accounts, using the current MeritRank settings.

**Export dataset · HTML** downloads a standalone copy with the current ego,
peer limit, active view, applied settings, and simulated accounts. The export embeds the full dataset and engine
and supports the same interactions without a connection.
