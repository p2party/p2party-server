// Run with Node. The experiment uses only integer node IDs and synthetic links.
import assert from "node:assert/strict";

const trials = 8;
const requestsPerTrial = 128;
const seed = 20261201;
const rings = 3;
const maxHops = 8;
const localRadius = 2;

function randomSource(initial) {
  let state = initial;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 2 ** 32;
  };
}

function shuffle(items, random) {
  for (let i = items.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1));
    [items[i], items[j]] = [items[j], items[i]];
  }
  return items;
}

function makeGraph(size, islandSize, random) {
  const graph = Array.from({ length: size }, () => new Set());
  for (let start = 0; start < size; start += islandSize) {
    const group = Array.from({ length: islandSize }, (_, i) => start + i);
    for (let ring = 0; ring < rings; ring++) {
      shuffle(group, random);
      for (let i = 0; i < group.length; i++) {
        const a = group[i];
        const b = group[(i + 1) % group.length];
        graph[a].add(b);
        graph[b].add(a);
      }
    }
  }
  return graph.map((peers) => [...peers]);
}

function walk(graph, source, excluded) {
  const parent = new Int32Array(graph.length).fill(-1);
  const distance = new Int32Array(graph.length).fill(-1);
  const visited = [source];
  distance[source] = 0;
  for (let cursor = 0; cursor < visited.length; cursor++) {
    const node = visited[cursor];
    for (const neighbor of graph[node]) {
      if (distance[neighbor] >= 0 || excluded?.has(neighbor)) continue;
      parent[neighbor] = node;
      distance[neighbor] = distance[node] + 1;
      visited.push(neighbor);
    }
  }
  return { parent, distance, visited };
}

// A pre-churn breadth-first spanning tree per connected component, rooted at
// the first node ID. Each subtree occupies a contiguous preorder interval.
function labelForest(graph) {
  const nodes = graph.map(() => ({
    root: -1,
    parent: -1,
    children: [],
    start: 0,
    end: 0,
  }));
  let position = 0;
  function label(node) {
    nodes[node].start = position++;
    for (const child of nodes[node].children) label(child);
    nodes[node].end = position;
  }
  for (let root = 0; root < graph.length; root++) {
    if (nodes[root].root !== -1) continue;
    const tree = walk(graph, root);
    for (const node of tree.visited) {
      nodes[node].root = root;
      nodes[node].parent = tree.parent[node];
      if (tree.parent[node] >= 0) nodes[tree.parent[node]].children.push(node);
    }
    label(root);
  }
  return nodes;
}

function routeByLabel(labels, source, destination, online, traffic, stats) {
  // The destination discloses (tree root, preorder slot) to the sender. Each
  // hop can see that label and forwards using its own parent/child intervals.
  const target = labels[destination];
  if (labels[source].root !== target.root) return record(stats, -1, 0, 0);
  let node = source;
  for (let hops = 1; hops <= maxHops; hops++) {
    const down = labels[node].children.find(
      (child) =>
        labels[child].start <= target.start && target.start < labels[child].end,
    );
    const next = down ?? labels[node].parent;
    assert(next >= 0);
    traffic[node]++;
    if (!online[next]) return record(stats, -1, hops, 1);
    if (next === destination) return record(stats, hops, hops, 1);
    node = next;
  }
  record(stats, -1, maxHops, 1);
}

function metrics() {
  return { hops: [], attempts: [], sendsPerNode: [], total: 0, maxFanout: 0 };
}

function record(stats, hops, attempts, fanout) {
  if (hops >= 0) stats.hops.push(hops);
  stats.attempts.push(attempts);
  stats.total += attempts;
  stats.maxFanout = Math.max(stats.maxFanout, fanout);
}

function boundedPath(tree, destination) {
  const hops = tree.distance[destination];
  if (hops < 0 || hops > maxHops) return [];
  const path = [destination];
  while (path.length <= hops) path.push(tree.parent[path.at(-1)]);
  return path.reverse();
}

function routeFromCache(paths, online, traffic, stats) {
  let attempts = 0;
  let tried = 0;
  for (const path of paths) {
    if (path.length < 2) continue;
    tried++;
    for (let i = 1; i < path.length; i++) {
      attempts++;
      traffic[path[i - 1]]++;
      if (!online[path[i]]) break;
      if (i === path.length - 1) return record(stats, i, attempts, tried);
    }
  }
  record(stats, -1, attempts, tried);
}

function cachedSpare(initial, primary) {
  // Both endpoints remain online throughout a trial. A direct link needs no spare.
  if (primary.length <= 2) return [];
  const excluded = new Set(primary.slice(1, -1));
  const tree = walk(initial, primary[0], excluded);
  return boundedPath(tree, primary.at(-1));
}

function flood(tree, graph, destination, radius, traffic, stats) {
  let attempts = 0;
  let maxFanout = 0;
  // Every receiver forwards once, suppresses duplicate deliveries and skips
  // its first ingress link. Other neighbors can still receive duplicate copies.
  for (const node of tree.visited) {
    if (tree.distance[node] >= radius) break;
    const fanout = graph[node].length - Number(tree.parent[node] >= 0);
    attempts += fanout;
    traffic[node] += fanout;
    maxFanout = Math.max(maxFanout, fanout);
  }
  const hops = tree.distance[destination];
  record(stats, hops <= radius ? hops : -1, attempts, maxFanout);
}

function distribution(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const quantile = (p) => sorted[Math.ceil(sorted.length * p) - 1] ?? null;
  return {
    p50: quantile(0.5),
    p95: quantile(0.95),
    max: sorted.at(-1) ?? null,
  };
}

function summarize(stats, sampleCount) {
  assert.equal(stats.attempts.length, sampleCount);
  assert.equal(
    stats.total,
    stats.sendsPerNode.reduce((sum, n) => sum + n, 0),
  );
  assert(stats.maxFanout <= 2 * rings);
  return {
    overlayDelivered: stats.hops.length,
    serverFallbackRequests: sampleCount - stats.hops.length,
    deliveredHops: distribution(stats.hops),
    peerSendAttempts: stats.total,
    meanAttemptsPerRequest: Number((stats.total / sampleCount).toFixed(2)),
    sendAttemptsPerRequest: distribution(stats.attempts),
    sendAttemptsPerLiveNodePerTrial: distribution(stats.sendsPerNode),
    maxNodeFanoutPerRequest: stats.maxFanout,
  };
}

function scenario(size, islandSize, departureFraction) {
  const stats = {
    cachedUnicast: metrics(),
    cachedUnicastWithSpare: metrics(),
    currentUnicast: metrics(),
    treeLabelUnicast: metrics(),
    twoHopFlood: metrics(),
    wholeComponentFlood: metrics(),
  };
  let withOneContact = 0;
  let entryOffline = 0;
  const liveCounts = [];
  for (let trial = 0; trial < trials; trial++) {
    const random = randomSource(seed + trial * 65537 + size * 41 + islandSize);
    const initial = makeGraph(size, islandSize, random);
    const labels = labelForest(initial);
    const ids = Array.from(initial.keys());
    const byDeparture = shuffle([...ids], random);
    const survivors = byDeparture.slice(Math.round(size * departureFraction));
    const online = new Uint8Array(size);
    for (const node of survivors) online[node] = 1;
    const graph = initial.map((peers, node) =>
      online[node] ? peers.filter((p) => online[p]) : [],
    );
    assert(
      initial.every(
        (peers, i) =>
          !peers.includes(i) &&
          peers.length <= 2 * rings &&
          peers.every((p) => initial[p].includes(i)),
      ),
    );
    liveCounts.push(survivors.length);
    const traffic = Object.fromEntries(
      Object.keys(stats).map((key) => [key, new Uint32Array(size)]),
    );
    const pick = (items) => items[Math.floor(random() * items.length)];
    for (let query = 0; query < requestsPerTrial; query++) {
      const source = pick(survivors);
      let destination = pick(survivors);
      while (destination === source) destination = pick(survivors);
      const before = walk(initial, source);
      const now = walk(graph, source);
      routeByLabel(
        labels,
        source,
        destination,
        online,
        traffic.treeLabelUnicast,
        stats.treeLabelUnicast,
      );
      const primary = boundedPath(before, destination);
      routeFromCache(
        [primary],
        online,
        traffic.cachedUnicast,
        stats.cachedUnicast,
      );
      routeFromCache(
        [primary, cachedSpare(initial, primary)],
        online,
        traffic.cachedUnicastWithSpare,
        stats.cachedUnicastWithSpare,
      );
      routeFromCache(
        [boundedPath(now, destination)],
        online,
        traffic.currentUnicast,
        stats.currentUnicast,
      );
      flood(
        now,
        graph,
        destination,
        localRadius,
        traffic.twoHopFlood,
        stats.twoHopFlood,
      );
      flood(
        now,
        graph,
        destination,
        Infinity,
        traffic.wholeComponentFlood,
        stats.wholeComponentFlood,
      );
      // Use this query's uniformly sampled source as the newcomer's target.
      // A separate first hop to an independently known contact uses one hop.
      const contact = pick(ids);
      if (!online[contact]) entryOffline++;
      else if (now.distance[contact] >= 0 && now.distance[contact] < maxHops)
        withOneContact++;
    }
    for (const name of Object.keys(stats))
      for (const node of survivors)
        stats[name].sendsPerNode.push(traffic[name][node]);
  }
  const sampleCount = trials * requestsPerTrial;
  const methods = Object.fromEntries(
    Object.entries(stats).map(([name, data]) => [
      name,
      summarize(data, sampleCount),
    ]),
  );
  assert(
    methods.cachedUnicast.overlayDelivered <=
      methods.cachedUnicastWithSpare.overlayDelivered,
  );
  assert(
    methods.cachedUnicastWithSpare.overlayDelivered <=
      methods.currentUnicast.overlayDelivered,
  );
  assert(
    methods.treeLabelUnicast.overlayDelivered <=
      methods.currentUnicast.overlayDelivered,
  );
  assert(
    methods.twoHopFlood.overlayDelivered <=
      methods.wholeComponentFlood.overlayDelivered,
  );
  if (departureFraction === 0) {
    assert.deepEqual(methods.cachedUnicast, methods.currentUnicast);
    assert.deepEqual(methods.cachedUnicast, methods.cachedUnicastWithSpare);
  }
  assert(liveCounts.every((count) => count === liveCounts[0]));
  return {
    initialNodes: size,
    initialIslandSize: islandSize,
    departureFraction,
    onlineNodes: liveCounts[0],
    sampleCount,
    newcomer: {
      noPriorLinkReachable: 0,
      onePriorContactReachable: withOneContact,
      priorContactOffline: entryOffline,
    },
    methods,
  };
}

const results = [];
for (const size of [64, 256, 1024])
  for (const fraction of [0, 0.2]) results.push(scenario(size, size, fraction));
for (const fraction of [0, 0.2]) results.push(scenario(256, 32, fraction));

console.log(
  JSON.stringify(
    {
      model: "Peer-assisted delivery of a single opaque signaling envelope",
      reproduction: "node tools/peer-signaling/simulate.mjs",
      seed,
      trials,
      requestsPerTrial,
      maxDegree: 2 * rings,
      maxUnicastHops: maxHops,
      localFloodRadius: localRadius,
      assumptions: [
        "Each island is the union of three independently shuffled rings of existing, consenting, bidirectional authenticated links. A global island assumes cross-room links already exist.",
        "A random fraction of nodes leaves between route selection and traffic. Both endpoints of each request survive. A failed overlay delivery counts as one request sent to an available server. Actual server delivery is unmeasured.",
        "Cached unicast is given a shortest path from before churn. Current unicast has a perfect map after churn. Both assume the sender already knows a routable destination. Route discovery, maintenance, acknowledgments, byte sizes, latency, failures during routing and reward proofs are outside the model.",
        "The one-spare policy also caches a second shortest path that excludes the primary path's intermediate nodes. Both paths are capped at eight hops. A failed next hop reports failure to the sender for free, then the sender tries the spare once. The sends along the failed prefix count. Route distribution, failure feedback and timeouts are unmeasured.",
        "Tree-label unicast builds a breadth-first tree per original component using its lowest-ID root and labels subtrees by preorder. Forwarders use only their parent, child intervals and destination label (root, slot). The labeled setup is free in the model. The same label is linkable at every hop and exposes component and subtree information. A dead next hop, unmatched root or eight exhausted hops produces one server fallback; the model performs no local repair.",
        "Floods use surviving links and send until the radius or the full reachable component is covered, even after delivery. A send attempt counts one envelope on one directed link, including a failed cached hop. Peer load includes the original sender.",
        "The separate newcomer sample tries to reach a uniformly random surviving destination via one uniformly chosen previously known contact. A newcomer with no prior link needs an external introduction.",
      ],
      results,
    },
    null,
    2,
  ),
);
