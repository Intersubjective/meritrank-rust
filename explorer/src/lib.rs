use std::collections::BTreeMap;

use meritrank_core::quantiles::{
  calculate_quantiles_bounds, score_cluster, DEFAULT_NUM_SCORE_QUANTILES,
};
use meritrank_core::{Graph, MeritRank, MeritRankError, NodeId, Weight};
use wasm_bindgen::prelude::*;

const MAX_PEERS: usize = 200;
const SEED: u64 = 42;

#[wasm_bindgen]
pub struct Explorer {
  external_ids: Vec<i64>,
  internal_ids: BTreeMap<i64, NodeId>,
  base_nodes: usize,
  base_sybil_groups: Vec<(NodeId, [NodeId; 3])>,
  rank: Option<MeritRank>,
  walk_count: usize,
}

#[wasm_bindgen]
impl Explorer {
  /// Pairs contain two external account IDs per row, in canonical order.
  #[wasm_bindgen(constructor)]
  pub fn new(pairs: &[u32]) -> Result<Explorer, String> {
    if pairs.is_empty() || !pairs.len().is_multiple_of(2) {
      return Err("The graph must contain complete account pairs.".into());
    }
    let mut external_ids: Vec<_> =
      pairs.iter().copied().map(i64::from).collect();
    external_ids.sort_unstable();
    external_ids.dedup();

    let mut graph = Graph::new();
    let internal_ids: BTreeMap<_, _> = external_ids
      .iter()
      .map(|&id| (id, graph.get_new_nodeid()))
      .collect();
    for pair in pairs.chunks_exact(2) {
      let a = internal_ids[&i64::from(pair[0])];
      let b = internal_ids[&i64::from(pair[1])];
      graph
        .set_edge(a, b, 1.0)
        .map_err(|error| error.to_string())?;
      graph
        .set_edge(b, a, 1.0)
        .map_err(|error| error.to_string())?;
    }

    Ok(Self {
      base_nodes: external_ids.len(),
      base_sybil_groups: Vec::new(),
      external_ids,
      internal_ids,
      rank: Some(MeritRank::new(graph, 10_000)),
      walk_count: 10_000,
    })
  }

  /// Returns a peer count, then (ID, percentile) pairs in rank order, then (ID, ID) edge pairs.
  pub fn rank(
    &mut self,
    account: i64,
    alpha: f64,
    walks: usize,
  ) -> Result<Vec<f64>, String> {
    let ego = self.account_id(account)?;
    let scores = self
      .read_scores(ego, alpha, walks, |rank| rank.get_all_scores(ego, None))?;
    let bounds = percentile_bounds(&scores);
    let peers: Vec<_> = scores
      .into_iter()
      .filter(|&(id, score)| id != ego && score >= f64::EPSILON)
      .take(MAX_PEERS)
      .collect();

    let mut result = vec![peers.len() as f64];
    for &(id, score) in &peers {
      result.extend([
        self.external_ids[id] as f64,
        score_cluster(score, &bounds) as f64,
      ]);
    }
    let mut visible: Vec<_> = peers.iter().map(|&(id, _)| id).collect();
    visible.push(ego);
    visible.sort_unstable();

    let rank = self.rank.as_ref().expect("ranking engine initialized");
    for &source in &visible {
      let node = rank
        .graph
        .get_node_data(source)
        .expect("visible account exists");
      for (target, _) in node.get_outgoing_edges() {
        if source < target && visible.binary_search(&target).is_ok() {
          result.extend([
            self.external_ids[source] as f64,
            self.external_ids[target] as f64,
          ]);
        }
      }
    }
    Ok(result)
  }

  /// Returns a count of walks reaching the simulated accounts, then ranked (ID, raw score) pairs.
  pub fn experiment_frame(
    &mut self,
    account: i64,
    alpha: f64,
    walks: usize,
  ) -> Result<Vec<f64>, String> {
    let ego = self.account_id(account)?;
    let base_nodes = self.base_nodes;
    let (visits, scores) = self.read_scores(ego, alpha, walks, |rank| {
      let visits = rank.walks_visiting(ego, |node| node >= base_nodes)?;
      Ok((visits, rank.get_all_scores(ego, None)?))
    })?;
    let mut result = Vec::with_capacity(scores.len() * 2 + 1);
    result.push(visits as f64);
    for (id, score) in scores {
      if id != ego && score > 0.0 {
        result.extend([self.external_ids[id] as f64, score]);
      }
    }
    Ok(result)
  }

  /// Selects an account uniformly from the dataset and simulated accounts.
  pub fn random_account(
    &self,
    fraction: f64,
    exclude: Option<i64>,
  ) -> i64 {
    self.sample_account(fraction, exclude, self.external_ids.len())
  }

  /// Selects an original account for the experiment baseline.
  pub fn random_dataset_account(
    &self,
    fraction: f64,
    exclude: Option<i64>,
  ) -> i64 {
    self.sample_account(fraction, exclude, self.base_nodes)
  }

  /// Selects an original mutual contact for the experiment's gateway.
  pub fn experiment_gateway(
    &self,
    account: i64,
    preferred: Option<i64>,
  ) -> Result<i64, String> {
    let ego = self.account_id(account)?;
    if ego >= self.base_nodes {
      return Err("Select an original account for the experiment.".into());
    }
    let rank = self.rank.as_ref().expect("ranking engine initialized");
    let node = rank.graph.get_node_data(ego).expect("account exists");
    let contacts = node
      .get_outgoing_edges()
      .filter(|&(target, _)| target < self.base_nodes)
      .map(|(target, _)| self.external_ids[target]);
    contacts
      .min_by_key(|&contact| (Some(contact) != preferred, contact))
      .ok_or_else(|| {
        format!("Account {account} has no mutual contact in the sample.")
      })
  }

  /// Validates a chosen gateway and checks whether it is directly linked to the ego.
  pub fn experiment_gateway_is_direct(
    &self,
    account: i64,
    gateway: i64,
  ) -> Result<bool, String> {
    let ego = self.account_id(account)?;
    let gateway = self.account_id(gateway)?;
    if ego >= self.base_nodes || gateway >= self.base_nodes || ego == gateway {
      return Err("Select a different original account as the gateway.".into());
    }
    let rank = self.rank.as_ref().expect("ranking engine initialized");
    rank
      .graph
      .edge_weight(ego, gateway)
      .map(|weight| weight.is_some_and(|value| value > 0.0))
      .map_err(|error| error.to_string())
  }

  /// Connects a new trio of simulated accounts to the parent and to one another.
  /// Negative external IDs keep the simulation separate from CSV account IDs.
  pub fn add_sybils(
    &mut self,
    account: i64,
  ) -> Result<Vec<f64>, String> {
    let parent = self.account_id(account)?;
    let graph = &mut self
      .rank
      .as_mut()
      .expect("ranking engine initialized")
      .graph;
    let children = [
      graph.get_new_nodeid(),
      graph.get_new_nodeid(),
      graph.get_new_nodeid(),
    ];
    let group = [parent, children[0], children[1], children[2]];
    for (index, &source) in group.iter().enumerate() {
      for &target in &group[index + 1..] {
        graph
          .set_edge(source, target, 1.0)
          .map_err(|error| error.to_string())?;
        graph
          .set_edge(target, source, 1.0)
          .map_err(|error| error.to_string())?;
      }
    }
    if parent < self.base_nodes {
      self.base_sybil_groups.push((parent, children));
    }

    let mut ids = Vec::with_capacity(children.len());
    for child in children {
      let id = -((child - self.base_nodes + 1) as i64);
      self.internal_ids.insert(id, child);
      self.external_ids.push(id);
      ids.push(id as f64);
    }
    Ok(ids)
  }

  /// Restores the dataset graph and discards all simulated accounts.
  pub fn remove_sybils(&mut self) -> Result<(), String> {
    let graph = &mut self
      .rank
      .as_mut()
      .expect("ranking engine initialized")
      .graph;
    for (parent, children) in self.base_sybil_groups.drain(..) {
      for child in children {
        graph
          .remove_edge(parent, child)
          .map_err(|error| error.to_string())?;
        graph
          .remove_edge(child, parent)
          .map_err(|error| error.to_string())?;
      }
    }
    graph.nodes.truncate(self.base_nodes);
    for id in self.external_ids.drain(self.base_nodes..) {
      self.internal_ids.remove(&id);
    }
    Ok(())
  }

  /// Computes the percentile bucket of `target` from `account`'s point of view.
  pub fn percentile(
    &mut self,
    account: i64,
    target: i64,
    alpha: f64,
    walks: usize,
  ) -> Result<usize, String> {
    let ego = self.account_id(account)?;
    let peer = self.account_id(target)?;
    self.read_scores(ego, alpha, walks, |rank| {
      let score = rank.get_node_score(ego, peer)?;
      if score < f64::EPSILON {
        return Ok(0);
      }
      let bounds = percentile_bounds(&rank.get_all_scores(ego, None)?);
      Ok(score_cluster(score, &bounds))
    })
  }
}

impl Explorer {
  fn sample_account(
    &self,
    fraction: f64,
    exclude: Option<i64>,
    population: usize,
  ) -> i64 {
    let excluded = exclude
      .and_then(|id| self.internal_ids.get(&id))
      .copied()
      .filter(|&id| id < population);
    let count = population - usize::from(excluded.is_some());
    let index = ((fraction * count as f64) as usize).min(count - 1);
    self.external_ids
      [index + usize::from(excluded.is_some_and(|id| index >= id))]
  }

  fn account_id(
    &self,
    account: i64,
  ) -> Result<NodeId, String> {
    self
      .internal_ids
      .get(&account)
      .copied()
      .ok_or_else(|| format!("Account {account} is absent from the sample."))
  }

  fn read_scores<T>(
    &mut self,
    ego: NodeId,
    alpha: f64,
    walks: usize,
    read: impl FnOnce(&MeritRank) -> Result<T, MeritRankError>,
  ) -> Result<T, String> {
    if !(0.0..=0.99).contains(&alpha) || !(100..=50_000).contains(&walks) {
      return Err("Enter alpha from 0 to 0.99 and 100 to 50,000 walks.".into());
    }
    if walks != self.walk_count {
      let graph = self.rank.take().expect("ranking engine initialized").graph;
      self.rank = Some(MeritRank::new(graph, walks));
      self.walk_count = walks;
    }
    let rank = self.rank.as_mut().expect("ranking engine initialized");
    rank.alpha = alpha;
    rank.reseed(SEED);
    let result = rank.calculate(ego).and_then(|()| read(rank));
    rank.clear_walks();
    rank.take_dirty_egos();
    result.map_err(|error| error.to_string())
  }
}

fn percentile_bounds(scores: &[(NodeId, Weight)]) -> Vec<Weight> {
  let positive_scores = scores
    .iter()
    .map(|&(_, score)| score)
    .filter(|&score| score >= f64::EPSILON)
    .collect();
  calculate_quantiles_bounds(positive_scores, DEFAULT_NUM_SCORE_QUANTILES)
}

#[cfg(test)]
mod tests {
  use super::*;

  #[test]
  fn ranks_through_the_graph_and_preserves_only_actual_edges() {
    let mut explorer = Explorer::new(&[1, 200, 200, 9000]).unwrap();
    let ranked = explorer.rank(1, 0.85, 1000).unwrap();
    assert_eq!(ranked[0], 2.0);
    assert_eq!(ranked[1], 200.0);
    assert!(ranked[2] > ranked[4]);
    assert_eq!(ranked[3], 9000.0);
    assert!(ranked[4] > 0.0);
    assert_eq!(&ranked[5..], &[1.0, 200.0, 200.0, 9000.0]);

    assert_eq!(explorer.rank(1, 0.0, 100).unwrap(), [0.0]);
    assert_eq!(explorer.rank(1, 0.85, 1000).unwrap(), ranked);
    assert_eq!(explorer.rank(9000, 0.85, 1000).unwrap()[3], 1.0);
    assert!(explorer.rank(2, 0.85, 1000).is_err());
    assert!(explorer.rank(1, f64::NAN, 1000).is_err());
    assert!(explorer.rank(1, 0.85, 0).is_err());
  }

  #[test]
  fn reciprocal_percentile_uses_the_peer_as_ego() {
    let mut explorer =
      Explorer::new(&[1, 200, 200, 9000, 9000, 9001, 9000, 9002]).unwrap();
    assert_eq!(explorer.experiment_gateway(9000, None).unwrap(), 200);
    assert_eq!(explorer.experiment_gateway(9000, Some(9001)).unwrap(), 9001);
    assert!(explorer.experiment_gateway_is_direct(9000, 9001).unwrap());
    assert!(!explorer.experiment_gateway_is_direct(9000, 1).unwrap());
    assert!(explorer.experiment_gateway_is_direct(9000, 9000).is_err());
    let forward = explorer.percentile(1, 9000, 0.85, 1000).unwrap();
    let reverse = explorer.percentile(9000, 1, 0.85, 1000).unwrap();
    assert!(forward > reverse && reverse > 0);
    for (ego, target, percentile) in [(1, 9000, forward), (9000, 1, reverse)] {
      let ranks = explorer.rank(ego, 0.85, 1000).unwrap();
      let peer_count = ranks[0] as usize;
      let target_percentile = ranks[1..1 + 2 * peer_count]
        .chunks_exact(2)
        .find(|pair| pair[0] == target as f64)
        .unwrap()[1];
      assert_eq!(target_percentile, percentile as f64);
    }
    assert_eq!(explorer.percentile(9000, 1, 0.0, 100).unwrap(), 0);
  }

  #[test]
  fn nested_sybils_form_mutual_cliques_and_reset_cleanly() {
    let mut explorer = Explorer::new(&[1, 200]).unwrap();
    let baseline = explorer.rank(1, 0.3, 10_000).unwrap();
    assert_eq!(explorer.experiment_frame(1, 0.3, 10_000).unwrap()[0], 0.0);
    assert!(explorer.add_sybils(-1).is_err());
    assert_eq!(explorer.add_sybils(1).unwrap(), [-1.0, -2.0, -3.0]);
    assert_eq!(explorer.add_sybils(-1).unwrap(), [-4.0, -5.0, -6.0]);
    let experiment = explorer.experiment_frame(1, 0.3, 10_000).unwrap();
    assert!(experiment[0] > 0.0 && experiment[0] <= 10_000.0);
    assert!(experiment[1..].chunks_exact(2).any(|pair| pair[0] < 0.0));
    assert_eq!(explorer.random_account(0.0, Some(1)), 200);
    assert_eq!(explorer.random_account(0.99, Some(-6)), -5);
    assert_eq!(explorer.random_dataset_account(0.99, Some(200)), 1);
    assert_eq!(explorer.experiment_gateway(1, Some(-1)).unwrap(), 200);
    assert!(explorer.experiment_gateway(-1, None).is_err());

    let rank = explorer.rank(-1, 0.3, 10_000).unwrap();
    let count = rank[0] as usize;
    let peer_ids: Vec<_> = rank[1..1 + count * 2]
      .chunks_exact(2)
      .map(|p| p[0])
      .collect();
    for peer in [1.0, -2.0, -3.0, -4.0, -5.0, -6.0] {
      assert!(peer_ids.contains(&peer));
    }
    let edges: Vec<_> = rank[1 + count * 2..].chunks_exact(2).collect();
    assert!(edges.contains(&[1.0, -1.0].as_slice()));
    assert!(edges.contains(&[-1.0, -4.0].as_slice()));
    assert!(edges.contains(&[-4.0, -5.0].as_slice()));
    assert!(!edges.contains(&[1.0, -4.0].as_slice()));

    explorer.remove_sybils().unwrap();
    assert!(explorer.rank(-1, 0.3, 10_000).is_err());
    assert_eq!(explorer.rank(1, 0.3, 10_000).unwrap(), baseline);
    assert_eq!(explorer.add_sybils(200).unwrap(), [-1.0, -2.0, -3.0]);
  }
}
