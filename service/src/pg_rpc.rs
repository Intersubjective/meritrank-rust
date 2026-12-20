//! In-process RPC for the PostgreSQL wire listener (`pg_server`). Semantics match
//! `psql-connector` `lib.rs` + `rpc.rs` (validation, bounds, Fail → empty reads, sync stamp).

use crate::data::*;
use crate::state_manager::MultiGraphProcessor;

use serde::Deserialize;
use serde_json::value::RawValue;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;

static SYNC_STAMP: AtomicU64 = AtomicU64::new(0);

const TIMEOUT_SQLSTATE_PREFIX: &str = "SQLSTATE:57014:";

fn deadline_exceeded_err() -> String {
  format!("{TIMEOUT_SQLSTATE_PREFIX} meritrank: call deadline exceeded")
}

#[derive(Debug)]
pub enum Reply {
  Scores(Vec<ScoreResult>),
  Graph(Vec<GraphResult>),
  Nodes(Vec<(String,)>),
  Edges(Vec<(String, String, f64)>),
  Connections(Vec<(String, String)>),
  Filter(Vec<u8>),
  Ok,
}

#[derive(Debug, Deserialize)]
struct PgEnvelope<'a> {
  op: String,
  #[serde(borrow)]
  args: Vec<&'a RawValue>,
  #[serde(default = "default_timeout_ms")]
  timeout_ms: u64,
}

fn default_timeout_ms() -> u64 {
  10_000
}

pub async fn execute(
  processor: &MultiGraphProcessor,
  json: &str,
) -> Result<Reply, String> {
  let env: PgEnvelope<'_> =
    serde_json::from_str(json).map_err(|e| format!("invalid request json: {e}"))?;
  let budget = Duration::from_millis(env.timeout_ms);
  match tokio::time::timeout(budget, dispatch(processor, env)).await {
    Ok(r) => r,
    Err(_) => Err(deadline_exceeded_err()),
  }
}

async fn dispatch(
  processor: &MultiGraphProcessor,
  env: PgEnvelope<'_>,
) -> Result<Reply, String> {
  let op = env.op.as_str();
  let a = env.args;
  match op {
    "mr_node_score" => {
      need_len(&a, 3, op)?;
      let src = require(opt_text(a[0])?, "src")?;
      let dst = require(opt_text(a[1])?, "dst")?;
      let context = ctx(opt_text(a[2])?);
      let resp = processor
        .process_request(&Request {
          subgraph: context,
          data:     ReqData::ReadNodeScore(OpReadNodeScore { ego: src, target: dst }),
        })
        .await;
      scores_reply(resp)
    },
    "mr_scores" => {
      need_len(&a, 10, op)?;
      let ego = require(opt_text(a[0])?, "ego")?;
      let hide_personal = opt_bool(a[1], false)?;
      let context = ctx(opt_text(a[2])?);
      // `kind` (a[3]) kept for SQL signature; ignored (D14).
      let _ = a[3];
      let lt = opt_f64(a[4])?;
      let lte = opt_f64(a[5])?;
      let gt = opt_f64(a[6])?;
      let gte = opt_f64(a[7])?;
      let index = opt_i64(a[8])?.unwrap_or(0) as u32;
      let count = opt_i64(a[9])?.unwrap_or(i32::MAX as i64) as u32;
      let (score_lt, score_lte, score_gt, score_gte) = map_bounds(lt, lte, gt, gte)?;
      let resp = processor
        .process_request(&Request {
          subgraph: context,
          data:     ReqData::ReadScores(OpReadScores {
            ego,
            score_options: FilterOptions {
              node_kind:     None,
              hide_personal,
              score_lt,
              score_lte,
              score_gt,
              score_gte,
              index,
              count,
            },
          }),
        })
        .await;
      scores_reply(resp)
    },
    "mr_graph" => {
      need_len(&a, 6, op)?;
      let ego = require(opt_text(a[0])?, "ego")?;
      let focus = require(opt_text(a[1])?, "focus")?;
      let context = ctx(opt_text(a[2])?);
      let positive_only = opt_bool(a[3], false)?;
      let index = opt_i64(a[4])?.unwrap_or(0) as u64;
      let count = opt_i64(a[5])?.unwrap_or(i32::MAX as i64) as u64;
      let resp = processor
        .process_request(&Request {
          subgraph: context,
          data:     ReqData::ReadGraph(OpReadGraph {
            ego,
            focus,
            positive_only,
            index,
            count,
          }),
        })
        .await;
      graph_reply(resp)
    },
    "mr_neighbors" => {
      need_len(&a, 12, op)?;
      let ego = require(opt_text(a[0])?, "ego")?;
      let focus = require(opt_text(a[1])?, "focus")?;
      let direction = match opt_i64(a[2])? {
        Some(d @ (0 | 1 | 2)) => d,
        _ => {
          return Err(
            "direction should be 0 (all), 1 (outbound) or 2 (inbound)".into(),
          );
        },
      };
      let hide_personal = opt_bool(a[3], false)?;
      let context = ctx(opt_text(a[4])?);
      // `kind` (a[5]) kept for SQL signature; ignored (D14).
      let _ = a[5];
      let lt = opt_f64(a[6])?;
      let lte = opt_f64(a[7])?;
      let gt = opt_f64(a[8])?;
      let gte = opt_f64(a[9])?;
      let index = opt_i64(a[10])?.unwrap_or(0) as u32;
      let count = opt_i64(a[11])?.unwrap_or(i32::MAX as i64) as u32;
      let (score_lt, score_lte, score_gt, score_gte) = map_bounds(lt, lte, gt, gte)?;
      let resp = processor
        .process_request(&Request {
          subgraph: context,
          data:     ReqData::ReadNeighbors(OpReadNeighbors {
            ego,
            focus,
            direction,
            kind:          None,
            hide_personal,
            lt:            score_lt,
            lte:           score_lte,
            gt:            score_gt,
            gte:           score_gte,
            index,
            count,
          }),
        })
        .await;
      scores_reply(resp)
    },
    "mr_nodelist" => {
      need_len(&a, 1, op)?;
      let context = ctx(opt_text(a[0])?);
      let resp = processor
        .process_request(&Request {
          subgraph: context,
          data:     ReqData::ReadNodeList,
        })
        .await;
      nodes_reply(resp)
    },
    "mr_edgelist" => {
      need_len(&a, 1, op)?;
      let context = ctx(opt_text(a[0])?);
      let resp = processor
        .process_request(&Request {
          subgraph: context,
          data:     ReqData::ReadEdges,
        })
        .await;
      edges_reply(resp)
    },
    "mr_connected" => {
      need_len(&a, 2, op)?;
      let src = require(opt_text(a[0])?, "src")?;
      let context = ctx(opt_text(a[1])?);
      let resp = processor
        .process_request(&Request {
          subgraph: context,
          data:     ReqData::ReadConnected(OpReadConnected { node: src }),
        })
        .await;
      connections_reply(resp)
    },
    "mr_mutual_scores" => {
      need_len(&a, 2, op)?;
      let ego = require(opt_text(a[0])?, "src")?;
      let context = ctx(opt_text(a[1])?);
      let resp = processor
        .process_request(&Request {
          subgraph: context,
          data:     ReqData::ReadMutualScores(OpReadMutualScores { ego }),
        })
        .await;
      scores_reply(resp)
    },
    "mr_get_new_edges_filter" => {
      need_len(&a, 1, op)?;
      let src = require(opt_text(a[0])?, "src")?;
      let resp = processor
        .process_request(&Request {
          subgraph: String::new(),
          data:     ReqData::ReadNewEdgesFilter(OpReadNewEdgesFilter { src }),
        })
        .await;
      filter_reply(resp)
    },
    "mr_sync" => {
      need_len(&a, 1, op)?;
      let _timeout_msec = opt_i64(a[0])?;
      let stamp = SYNC_STAMP.fetch_add(1, Ordering::SeqCst) + 1;
      let resp = processor
        .process_request(&Request {
          subgraph: String::new(),
          data:     ReqData::Sync(stamp),
        })
        .await;
      ok_reply(resp)
    },
    "mr_create_context" => {
      need_len(&a, 1, op)?;
      let context = ctx(opt_text(a[0])?);
      let resp = processor
        .process_request(&Request {
          subgraph: context,
          data:     ReqData::WriteCreateContext,
        })
        .await;
      ok_reply(resp)
    },
    "mr_put_edge" => {
      need_len(&a, 5, op)?;
      let src = require(opt_text(a[0])?, "src")?;
      let dst = require(opt_text(a[1])?, "dst")?;
      let weight = require(opt_f64(a[2])?, "weight")?;
      let context = ctx(opt_text(a[3])?);
      let index = require(opt_i64(a[4])?, "index")?;
      let magnitude = if index < 0 { 0u32 } else { index as u32 };
      let resp = processor
        .process_request(&Request {
          subgraph: context,
          data:     ReqData::WriteEdge(OpWriteEdge {
            src:       src.clone(),
            dst:       dst.clone(),
            amount:    weight,
            magnitude,
          }),
        })
        .await;
      put_edge_reply(resp, src, dst, weight)
    },
    "mr_delete_edge" => {
      need_len(&a, 4, op)?;
      let src = require(opt_text(a[0])?, "src")?;
      let dst = require(opt_text(a[1])?, "dst")?;
      let context = ctx(opt_text(a[2])?);
      let index = require(opt_i64(a[3])?, "index")?;
      let resp = processor
        .process_request(&Request {
          subgraph: context,
          data:     ReqData::WriteDeleteEdge(OpWriteDeleteEdge { src, dst, index }),
        })
        .await;
      ok_reply(resp)
    },
    "mr_delete_node" => {
      need_len(&a, 3, op)?;
      let node = require(opt_text(a[0])?, "src")?;
      let context = ctx(opt_text(a[1])?);
      let index = require(opt_i64(a[2])?, "index")?;
      let resp = processor
        .process_request(&Request {
          subgraph: context,
          data:     ReqData::WriteDeleteNode(OpWriteDeleteNode { node, index }),
        })
        .await;
      ok_reply(resp)
    },
    "mr_set_zero_opinion" => {
      need_len(&a, 3, op)?;
      let node = require(opt_text(a[0])?, "node")?;
      let score = require(opt_f64(a[1])?, "score")?;
      let context = ctx(opt_text(a[2])?);
      let resp = processor
        .process_request(&Request {
          subgraph: context,
          data:     ReqData::WriteZeroOpinion(OpWriteZeroOpinion { node, score }),
        })
        .await;
      ok_reply(resp)
    },
    "mr_bulk_load_edges" => {
      need_len(&a, 6, op)?;
      let edges = parse_bulk_edge_arrays(&a[..5])?;
      let _timeout_msec = opt_i64(a[5])?;
      let resp = processor
        .process_request(&Request {
          subgraph: String::new(),
          data:     ReqData::WriteBulkEdges(OpWriteBulkEdges { edges }),
        })
        .await;
      ok_reply(resp)
    },
    "mr_set_new_edges_filter" => {
      need_len(&a, 2, op)?;
      let src = require(opt_text(a[0])?, "src")?;
      let filter = require(parse_filter_bytea(a[1])?, "filter")?;
      let resp = processor
        .process_request(&Request {
          subgraph: String::new(),
          data:     ReqData::WriteNewEdgesFilter(OpWriteNewEdgesFilter { src, filter }),
        })
        .await;
      match resp {
        Response::NotImplemented => {
          Err("meritrank: set_new_edges_filter not implemented".into())
        },
        other => ok_reply(other),
      }
    },
    "mr_fetch_new_edges" => {
      need_len(&a, 2, op)?;
      let src = require(opt_text(a[0])?, "src")?;
      let prefix = opt_text(a[1])?.unwrap_or_default();
      let resp = processor
        .process_request(&Request {
          subgraph: String::new(),
          data:     ReqData::WriteFetchNewEdges(OpWriteFetchNewEdges {
            src:    src.clone(),
            prefix,
          }),
        })
        .await;
      fetch_new_edges_reply(resp, src)
    },
    "mr_reset" => {
      need_len(&a, 0, op)?;
      let resp = processor
        .process_request(&Request {
          subgraph: String::new(),
          data:     ReqData::WriteReset,
        })
        .await;
      ok_reply(resp)
    },
    "mr_recalculate_clustering" => {
      need_len(&a, 2, op)?;
      let _blocking = opt_bool(a[0], true)?;
      let _timeout_msec = opt_i64(a[1])?;
      let resp = processor
        .process_request(&Request {
          subgraph: String::new(),
          data:     ReqData::WriteRecalculateClustering,
        })
        .await;
      ok_reply(resp)
    },
    "mr_service_url"
    | "mr_connector"
    | "mr_rpc_attempts"
    | "mr_service"
    | "mr_log_level"
    | "mr_zerorec" => Err(format!("meritrank: operation not available: {op}")),
    other => Err(format!("unknown operation: {other}")),
  }
}

//  ---- response mapping (connector rpc.rs) --------------------------------

fn scores_reply(resp: Response) -> Result<Reply, String> {
  match resp {
    Response::Scores(r) => Ok(Reply::Scores(r.scores)),
    Response::Fail => Ok(Reply::Scores(vec![])),
    other => unexpected(other),
  }
}

fn graph_reply(resp: Response) -> Result<Reply, String> {
  match resp {
    Response::Graph(r) => Ok(Reply::Graph(r.graph)),
    Response::Fail => Ok(Reply::Graph(vec![])),
    other => unexpected(other),
  }
}

fn nodes_reply(resp: Response) -> Result<Reply, String> {
  match resp {
    Response::NodeList(r) => Ok(Reply::Nodes(r.nodes)),
    Response::Fail => Ok(Reply::Nodes(vec![])),
    other => unexpected(other),
  }
}

fn edges_reply(resp: Response) -> Result<Reply, String> {
  match resp {
    Response::Edges(r) => Ok(Reply::Edges(
      r.edges
        .into_iter()
        .map(|e| (e.src, e.dst, e.weight))
        .collect(),
    )),
    Response::Fail => Ok(Reply::Edges(vec![])),
    other => unexpected(other),
  }
}

fn connections_reply(resp: Response) -> Result<Reply, String> {
  match resp {
    Response::Connections(r) => Ok(Reply::Connections(
      r.connections.into_iter().map(|c| (c.src, c.dst)).collect(),
    )),
    Response::Fail => Ok(Reply::Connections(vec![])),
    other => unexpected(other),
  }
}

fn filter_reply(resp: Response) -> Result<Reply, String> {
  match resp {
    Response::NewEdgesFilter(r) => Ok(Reply::Filter(r.bytes)),
    Response::NotImplemented => {
      Err("meritrank: get_new_edges_filter not implemented".into())
    },
    Response::Fail => Err("Service returned Fail".into()),
    other => unexpected(other),
  }
}

fn fetch_new_edges_reply(resp: Response, src: String) -> Result<Reply, String> {
  match resp {
    Response::NewEdges(r) => Ok(Reply::Scores(
      r.new_edges
        .into_iter()
        .map(|e| ScoreResult {
          ego:             src.clone(),
          target:          e.node,
          score:           e.score,
          reverse_score:   e.score_reversed,
          cluster:         e.cluster,
          reverse_cluster: e.cluster_reversed,
        })
        .collect(),
    )),
    Response::NotImplemented => {
      Err("meritrank: fetch_new_edges not implemented".into())
    },
    Response::Fail => Err("Service returned Fail".into()),
    other => unexpected(other),
  }
}

fn ok_reply(resp: Response) -> Result<Reply, String> {
  match resp {
    Response::Ok => Ok(Reply::Ok),
    Response::Fail => Err("Service returned Fail".into()),
    Response::NotImplemented => Err("meritrank: operation not implemented".into()),
    other => unexpected(other),
  }
}

fn put_edge_reply(
  resp: Response,
  src: String,
  dst: String,
  weight: f64,
) -> Result<Reply, String> {
  match resp {
    Response::Ok => Ok(Reply::Edges(vec![(src, dst, weight)])),
    Response::Fail => Err("Service returned Fail".into()),
    Response::NotImplemented => Err("meritrank: operation not implemented".into()),
    other => unexpected(other),
  }
}

fn unexpected(resp: Response) -> Result<Reply, String> {
  Err(format!("Unexpected response: {resp:?}"))
}

//  ---- argument parsing ---------------------------------------------------

fn need_len(args: &[&RawValue], n: usize, op: &str) -> Result<(), String> {
  if args.len() != n {
    return Err(format!(
      "{op}: expected {n} positional arguments, got {}",
      args.len()
    ));
  }
  Ok(())
}

fn ctx(c: Option<String>) -> String {
  c.unwrap_or_default()
}

fn require<T>(v: Option<T>, name: &str) -> Result<T, String> {
  v.ok_or_else(|| format!("{name} should not be null"))
}

fn from_raw<'de, T: Deserialize<'de>>(raw: &'de RawValue, what: &str) -> Result<T, String> {
  serde_json::from_str(raw.get()).map_err(|_| what.into())
}

fn opt_text(raw: &RawValue) -> Result<Option<String>, String> {
  if raw.get() == "null" {
    return Ok(None);
  }
  from_raw(raw, "expected text or null")
}

fn opt_bool(raw: &RawValue, default: bool) -> Result<bool, String> {
  if raw.get() == "null" {
    return Ok(default);
  }
  from_raw(raw, "expected boolean or null")
}

fn opt_i64(raw: &RawValue) -> Result<Option<i64>, String> {
  if raw.get() == "null" {
    return Ok(None);
  }
  from_raw(raw, "expected integer or null")
}

fn opt_f64(raw: &RawValue) -> Result<Option<f64>, String> {
  if raw.get() == "null" {
    return Ok(None);
  }
  from_raw(raw, "expected float or null")
}

fn parse_json_array<'de, T: Deserialize<'de>>(
  raw: &'de RawValue,
  name: &str,
) -> Result<Vec<T>, String> {
  serde_json::from_str(raw.get()).map_err(|_| format!("{name}: expected array"))
}

type BulkEdgeArrays = (
  Vec<String>,
  Vec<String>,
  Vec<f64>,
  Vec<i64>,
  Vec<String>,
);

fn parse_bulk_edge_arrays(arrays: &[&RawValue]) -> Result<Vec<BulkEdge>, String> {
  if arrays.len() != 5 {
    return Err("mr_bulk_load_edges: internal array slice length".into());
  }
  let (src_arr, dst_arr, weight_arr, magnitude_arr, context_arr): BulkEdgeArrays = (
    parse_json_array(arrays[0], "src_arr")?,
    parse_json_array(arrays[1], "dst_arr")?,
    parse_json_array(arrays[2], "weight_arr")?,
    parse_json_array(arrays[3], "magnitude_arr")?,
    parse_json_array(arrays[4], "context_arr")?,
  );
  let n = src_arr.len();
  if n != dst_arr.len()
    || n != weight_arr.len()
    || n != magnitude_arr.len()
    || n != context_arr.len()
  {
    return Err("All arrays must have the same length".into());
  }
  Ok(src_arr
    .into_iter()
    .zip(dst_arr)
    .zip(weight_arr)
    .zip(magnitude_arr)
    .zip(context_arr)
    .map(|((((src, dst), amount), mag), context)| BulkEdge {
      src,
      dst,
      amount,
      magnitude: mag.try_into().unwrap_or(0),
      context,
    })
    .collect())
}

/// Bytea on the wire: hex string without `0x` / `\x` prefix.
fn parse_filter_bytea(raw: &RawValue) -> Result<Option<Vec<u8>>, String> {
  if raw.get() == "null" {
    return Ok(None);
  }
  let hex: &str = from_raw(raw, "filter: expected hex text or null")?;
  decode_hex(hex).map(Some)
}

fn decode_hex(hex: &str) -> Result<Vec<u8>, String> {
  hex::decode(hex.trim()).map_err(|e| e.to_string())
}

fn map_bounds(
  lt: Option<f64>,
  lte: Option<f64>,
  gt: Option<f64>,
  gte: Option<f64>,
) -> Result<(f64, bool, f64, bool), String> {
  if lt.is_some() && lte.is_some() {
    return Err("either lt or lte is allowed!".into());
  }
  if gt.is_some() && gte.is_some() {
    return Err("either gt or gte is allowed!".into());
  }
  Ok((
    lt.unwrap_or_else(|| lte.unwrap_or(f64::MAX)),
    lte.is_some(),
    gt.unwrap_or_else(|| gte.unwrap_or(f64::MIN)),
    gte.is_some(),
  ))
}

#[cfg(test)]
mod tests {
  use super::*;

  #[test]
  fn map_bounds_defaults_and_conflicts() {
    let (lt, lte, gt, gte) = map_bounds(None, None, None, None).unwrap();
    assert_eq!(lt, f64::MAX);
    assert!(!lte);
    assert_eq!(gt, f64::MIN);
    assert!(!gte);
    assert!(map_bounds(Some(1.0), Some(1.0), None, None).is_err());
    assert!(map_bounds(None, None, Some(1.0), Some(1.0)).is_err());
    let (lt, lte, _, gte) = map_bounds(None, Some(1.0), None, Some(0.1)).unwrap();
    assert_eq!(lt, 1.0);
    assert!(lte);
    assert!(gte);
  }

  #[test]
  fn decode_hex_roundtrip() {
    assert_eq!(decode_hex("deadbeef").unwrap(), vec![0xde, 0xad, 0xbe, 0xef]);
    assert!(decode_hex("abc").is_err());
    assert!(decode_hex("gg").is_err());
  }

  #[test]
  fn parse_filter_bytea_hex() {
    let raw = RawValue::from_string(r#""0102""#.into()).unwrap();
    assert_eq!(parse_filter_bytea(&raw).unwrap(), Some(vec![1, 2]));
    let null = RawValue::from_string("null".into()).unwrap();
    assert_eq!(parse_filter_bytea(&null).unwrap(), None);
  }

  #[test]
  fn envelope_parses_default_timeout() {
    let env: PgEnvelope<'_> =
      serde_json::from_str(r#"{"op":"mr_reset","args":[]}"#).unwrap();
    assert_eq!(env.timeout_ms, 10_000);
    assert_eq!(env.op, "mr_reset");
  }

  #[test]
  fn require_null_is_error() {
    assert_eq!(
      require::<String>(None, "src").unwrap_err(),
      "src should not be null"
    );
  }

  #[test]
  fn bulk_arrays_roundtrip_and_magnitude_clamp() {
    let json = r#"[
      ["U1","U2"],
      ["U3","U4"],
      [1.0,2.5],
      [-1,0],
      ["",""]
    ]"#;
    let parsed: Vec<&RawValue> = serde_json::from_str(json).unwrap();
    let edges = parse_bulk_edge_arrays(&parsed).unwrap();
    assert_eq!(edges.len(), 2);
    assert_eq!(edges[0].src, "U1");
    assert_eq!(edges[1].dst, "U4");
    assert_eq!(edges[0].amount, 1.0);
    assert_eq!(edges[1].amount, 2.5);
    assert_eq!(edges[0].magnitude, 0);
    assert_eq!(edges[1].magnitude, 0);
  }

  #[test]
  fn bulk_arrays_length_mismatch() {
    let json = r#"[["U1"],["U2","U3"],[1.0],[0],[""]]"#;
    let parsed: Vec<&RawValue> = serde_json::from_str(json).unwrap();
    assert_eq!(
      parse_bulk_edge_arrays(&parsed).unwrap_err(),
      "All arrays must have the same length"
    );
  }

  #[test]
  fn float_roundtrip_in_bulk_weights() {
    let json = r#"[["U1"],["U2"],[0.1],[-1],[""]]"#;
    let parsed: Vec<&RawValue> = serde_json::from_str(json).unwrap();
    let edges = parse_bulk_edge_arrays(&parsed).unwrap();
    assert!((edges[0].amount - 0.1).abs() < 1e-12);
  }

  #[tokio::test]
  async fn execute_put_edge_returns_edge_row() {
    use crate::settings::Settings;
    let proc = MultiGraphProcessor::new(Settings::default());
    let json = r#"{
      "op":"mr_put_edge",
      "args":["U1","U2",1.0,"",-1],
      "timeout_ms":5000
    }"#;
    match execute(&proc, json).await.unwrap() {
      Reply::Edges(rows) => {
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].0, "U1");
        assert_eq!(rows[0].1, "U2");
        assert_eq!(rows[0].2, 1.0);
      },
      other => panic!("unexpected reply: {other:?}"),
    }
  }

  #[tokio::test]
  async fn execute_rejects_disallowed_op() {
    use crate::settings::Settings;
    let proc = MultiGraphProcessor::new(Settings::default());
    let err = execute(&proc, r#"{"op":"mr_log_level","args":[1]}"#)
      .await
      .unwrap_err();
    assert!(err.contains("not available"));
  }

  #[tokio::test]
  async fn execute_wrong_arg_count() {
    use crate::settings::Settings;
    let proc = MultiGraphProcessor::new(Settings::default());
    let err = execute(
      &proc,
      r#"{"op":"mr_connected","args":["U1"],"timeout_ms":5000}"#,
    )
    .await
    .unwrap_err();
    assert!(err.contains("expected 2 positional arguments"));
  }

  #[tokio::test]
  async fn execute_neighbors_direction_error() {
    use crate::settings::Settings;
    let proc = MultiGraphProcessor::new(Settings::default());
    let args = serde_json::json!([
      "U1", "U2", 9, false, "", "U", null, null, null, null, 0, 16
    ]);
    let json = format!(
      r#"{{"op":"mr_neighbors","args":{},"timeout_ms":5000}}"#,
      args
    );
    let err = execute(&proc, &json).await.unwrap_err();
    assert!(err.contains("direction should be"));
  }

  #[tokio::test]
  async fn execute_map_bounds_error() {
    use crate::settings::Settings;
    let proc = MultiGraphProcessor::new(Settings::default());
    let args = serde_json::json!([
      "U1", false, "", "U", 1.0, 1.0, null, null, 0, 16
    ]);
    let json = format!(
      r#"{{"op":"mr_scores","args":{},"timeout_ms":5000}}"#,
      args
    );
    let err = execute(&proc, &json).await.unwrap_err();
    assert!(err.contains("lt or lte"));
  }

  #[tokio::test]
  async fn execute_unknown_op() {
    use crate::settings::Settings;
    let proc = MultiGraphProcessor::new(Settings::default());
    let err = execute(&proc, r#"{"op":"mr_nope","args":[]}"#)
      .await
      .unwrap_err();
    assert!(err.contains("unknown operation"));
  }

  #[test]
  fn deadline_error_uses_query_canceled_sqlstate() {
    let err = deadline_exceeded_err();
    assert!(err.starts_with(TIMEOUT_SQLSTATE_PREFIX));
    assert!(err.contains("deadline exceeded"));
  }

  #[tokio::test]
  async fn execute_bulk_load_edges() {
    use crate::settings::Settings;
    let proc = MultiGraphProcessor::new(Settings::default());
    let json = r#"{
      "op":"mr_bulk_load_edges",
      "args":[
        ["U1","U2"],
        ["U2","U1"],
        [1.0,0.5],
        [-1,-1],
        ["",""],
        120000
      ],
      "timeout_ms":5000
    }"#;
    assert!(matches!(
      execute(&proc, json).await.unwrap(),
      Reply::Ok
    ));
  }

  #[tokio::test]
  async fn sync_stamp_increments() {
    use crate::settings::Settings;
    let before = SYNC_STAMP.load(Ordering::SeqCst);
    let proc = MultiGraphProcessor::new(Settings::default());
    execute(
      &proc,
      r#"{"op":"mr_sync","args":[6000000],"timeout_ms":5000}"#,
    )
    .await
    .unwrap();
    assert!(SYNC_STAMP.load(Ordering::SeqCst) > before);
  }
}