use crate::pg_rpc::Reply;
use crate::request_handler::max_frame_bytes;
use crate::state_manager::MultiGraphProcessor;
use crate::utils::log::*;

use async_trait::async_trait;
use futures::{stream, StreamExt};
use pgwire::api::auth::sasl::scram::{gen_salted_password, ScramAuth, ScramSecret};
use pgwire::api::auth::{
  AuthSource, DefaultServerParameterProvider, LoginInfo, Password, StartupHandler,
};
use pgwire::api::query::SimpleQueryHandler;
use pgwire::api::results::{DataRowEncoder, FieldFormat, FieldInfo, QueryResponse, Response};
use pgwire::api::{ClientInfo, PgWireServerHandlers, Type};
use pgwire::error::{ErrorInfo, PgWireError, PgWireResult, SEVERITY_ERROR};
use pgwire::tokio::process_socket;

use std::sync::Arc;
use tokio::net::TcpListener;
use tokio_util::sync::CancellationToken;

const PG_USER: &str = "meritrank";
const SCRAM_ITERATIONS: usize = 4096;

/// Fixed salt for the lifetime of this process; SCRAM verifier is derived from
/// `MERITRANK_PG_PASSWORD` at startup.
#[derive(Debug)]
struct MeritrankAuth {
  verifier: ScramSecret,
}

#[async_trait]
impl AuthSource for MeritrankAuth {
  async fn get_password(&self, login: &LoginInfo) -> PgWireResult<Password> {
    let user = login.user().unwrap_or_default();
    Err(PgWireError::InvalidPassword(user.to_owned()))
  }

  async fn get_scram_secret(
    &self,
    login: &LoginInfo,
  ) -> PgWireResult<(ScramSecret, Option<()>)> {
    let user = login.user().unwrap_or_default();
    if user == PG_USER {
      Ok((clone_scram_secret(&self.verifier), None))
    } else {
      Ok((mock_scram_verifier(), None))
    }
  }
}

fn clone_scram_secret(secret: &ScramSecret) -> ScramSecret {
  match secret {
    ScramSecret::SaltedPassword { salt, salted_password } => ScramSecret::SaltedPassword {
      salt:        salt.clone(),
      salted_password: salted_password.clone(),
    },
    ScramSecret::Verifier {
      salt,
      iterations,
      stored_key,
      server_key,
    } => ScramSecret::Verifier {
      salt:        salt.clone(),
      iterations:  *iterations,
      stored_key:  stored_key.clone(),
      server_key:  server_key.clone(),
    },
  }
}

fn mock_scram_verifier() -> ScramSecret {
  ScramSecret::Verifier {
    salt:        rand::random::<[u8; 16]>().to_vec(),
    iterations:  SCRAM_ITERATIONS,
    stored_key:  rand::random::<[u8; 32]>().to_vec(),
    server_key:  rand::random::<[u8; 32]>().to_vec(),
  }
}

fn build_scram_verifier(password: &str) -> Result<ScramSecret, String> {
  let salt = rand::random::<[u8; 16]>().to_vec();
  let salted =
    gen_salted_password(password, &salt, SCRAM_ITERATIONS).map_err(|e| e.to_string())?;
  Ok(ScramSecret::verifier_from_salted_password(
    salt,
    salted,
    SCRAM_ITERATIONS,
  ))
}

struct MeritrankHandlers {
  query:   Arc<MeritrankQuery>,
  startup: Arc<pgwire::api::auth::sasl::SASLAuthStartupHandler<DefaultServerParameterProvider>>,
}

impl PgWireServerHandlers for MeritrankHandlers {
  fn simple_query_handler(&self) -> Arc<impl SimpleQueryHandler> {
    self.query.clone()
  }

  fn startup_handler(&self) -> Arc<impl StartupHandler> {
    self.startup.clone()
  }
}

struct MeritrankQuery {
  processor: Arc<MultiGraphProcessor>,
}

fn user_error(code: &str, message: impl Into<String>) -> PgWireError {
  PgWireError::UserError(Box::new(ErrorInfo::new(
    SEVERITY_ERROR.to_owned(),
    code.to_owned(),
    message.into(),
  )))
}

fn text_field(name: &str) -> FieldInfo {
  FieldInfo::new(name.into(), None, None, Type::TEXT, FieldFormat::Text)
}

fn float_field(name: &str) -> FieldInfo {
  FieldInfo::new(name.into(), None, None, Type::FLOAT8, FieldFormat::Text)
}

fn int_field(name: &str) -> FieldInfo {
  FieldInfo::new(name.into(), None, None, Type::INT4, FieldFormat::Text)
}

fn reply_to_responses(reply: Reply) -> PgWireResult<Vec<Response>> {
  Ok(match reply {
    Reply::Ok => vec![scalar_text_ok()?],
    Reply::Filter(bytes) => vec![filter_response(bytes)?],
    Reply::Scores(rows) => scores_response(rows)?,
    Reply::Graph(rows) => graph_response(rows)?,
    Reply::Nodes(rows) => nodes_response(rows)?,
    Reply::Edges(rows) => edges_response(rows)?,
    Reply::Connections(rows) => connections_response(rows)?,
  })
}

fn scalar_text_ok() -> PgWireResult<Response> {
  let schema = Arc::new(vec![text_field("mr_sync")]);
  let schema_ref = schema.clone();
  let mut enc = DataRowEncoder::new(schema_ref);
  enc.encode_field(&Some("Ok"))?;
  let row = enc.take_row();
  Ok(Response::Query(QueryResponse::new(
    schema,
    stream::once(async move { Ok(row) }),
  )))
}

fn filter_response(bytes: Vec<u8>) -> PgWireResult<Response> {
  let schema = Arc::new(vec![FieldInfo::new(
    "mr_get_new_edges_filter".into(),
    None,
    None,
    Type::BYTEA,
    FieldFormat::Text,
  )]);
  let schema_ref = schema.clone();
  let mut enc = DataRowEncoder::new(schema_ref);
  enc.encode_field(&Some(bytes))?;
  let row = enc.take_row();
  Ok(Response::Query(QueryResponse::new(
    schema,
    stream::once(async move { Ok(row) }),
  )))
}

fn scores_response(rows: Vec<crate::data::ScoreResult>) -> PgWireResult<Vec<Response>> {
  let schema = Arc::new(vec![
    text_field("src"),
    text_field("dst"),
    float_field("score_value_of_dst"),
    float_field("score_value_of_src"),
    int_field("score_cluster_of_dst"),
    int_field("score_cluster_of_src"),
  ]);
  encode_rows(schema, rows, |enc, s| {
    enc.encode_field(&Some(s.ego.as_str()))?;
    enc.encode_field(&Some(s.target.as_str()))?;
    enc.encode_field(&Some(s.score))?;
    enc.encode_field(&Some(s.reverse_score))?;
    enc.encode_field(&Some(s.cluster as i32))?;
    enc.encode_field(&Some(s.reverse_cluster as i32))?;
    Ok(())
  })
}

fn graph_response(rows: Vec<crate::data::GraphResult>) -> PgWireResult<Vec<Response>> {
  let schema = Arc::new(vec![
    text_field("src"),
    text_field("dst"),
    float_field("weight"),
    float_field("score_value_of_dst"),
    float_field("score_value_of_ego"),
    int_field("score_cluster_of_dst"),
    int_field("score_cluster_of_ego"),
  ]);
  encode_rows(schema, rows, |enc, g| {
    enc.encode_field(&Some(g.src.as_str()))?;
    enc.encode_field(&Some(g.dst.as_str()))?;
    enc.encode_field(&Some(g.weight))?;
    enc.encode_field(&Some(g.score))?;
    enc.encode_field(&Some(g.reverse_score))?;
    enc.encode_field(&Some(g.cluster as i32))?;
    enc.encode_field(&Some(g.reverse_cluster as i32))?;
    Ok(())
  })
}

fn nodes_response(rows: Vec<(String,)>) -> PgWireResult<Vec<Response>> {
  let schema = Arc::new(vec![text_field("node")]);
  encode_rows(schema, rows, |enc, (node,)| {
    enc.encode_field(&Some(node.as_str()))?;
    Ok(())
  })
}

fn edges_response(rows: Vec<(String, String, f64)>) -> PgWireResult<Vec<Response>> {
  let schema = Arc::new(vec![
    text_field("src"),
    text_field("dst"),
    float_field("weight"),
  ]);
  encode_rows(schema, rows, |enc, (src, dst, weight)| {
    enc.encode_field(&Some(src.as_str()))?;
    enc.encode_field(&Some(dst.as_str()))?;
    enc.encode_field(&Some(*weight))?;
    Ok(())
  })
}

fn connections_response(rows: Vec<(String, String)>) -> PgWireResult<Vec<Response>> {
  let schema = Arc::new(vec![text_field("src"), text_field("dst")]);
  encode_rows(schema, rows, |enc, (src, dst)| {
    enc.encode_field(&Some(src.as_str()))?;
    enc.encode_field(&Some(dst.as_str()))?;
    Ok(())
  })
}

fn encode_rows<T, F>(
  schema: Arc<Vec<FieldInfo>>,
  rows: Vec<T>,
  encode: F,
) -> PgWireResult<Vec<Response>>
where
  T: Send + 'static,
  F: Fn(&mut DataRowEncoder, &T) -> PgWireResult<()> + Send + 'static,
{
  let schema_for_rows = schema.clone();
  let mut enc = DataRowEncoder::new(schema_for_rows);
  let row_stream = stream::iter(rows).map(move |row| {
    encode(&mut enc, &row)?;
    Ok(enc.take_row())
  });
  Ok(vec![Response::Query(QueryResponse::new(schema, row_stream))])
}

#[async_trait]
impl SimpleQueryHandler for MeritrankQuery {
  async fn do_query<C>(&self, _client: &mut C, query: &str) -> PgWireResult<Vec<Response>>
  where
    C: ClientInfo + pgwire::api::ClientPortalStore + Unpin + Send + Sync,
    C::PortalStore: pgwire::api::store::PortalStore,
  {
    if query.len() > max_frame_bytes() {
      return Err(user_error(
        "54000",
        format!(
          "query exceeds MERITRANK_MAX_FRAME_BYTES limit ({})",
          max_frame_bytes()
        ),
      ));
    }

    match crate::pg_rpc::execute(self.processor.as_ref(), query).await {
      Ok(reply) => reply_to_responses(reply),
      Err(msg) => Err(pg_rpc_error(&msg)),
    }
  }
}

fn pg_rpc_error(message: &str) -> PgWireError {
  if let Some(rest) = message.strip_prefix("SQLSTATE:") {
    let mut parts = rest.splitn(2, ':');
    if let (Some(code), Some(msg)) = (parts.next(), parts.next()) {
      if code.len() == 5 {
        return user_error(code, msg);
      }
    }
  }
  user_error("P0001", message)
}

fn make_handlers(
  password_verifier: ScramSecret,
  processor: Arc<MultiGraphProcessor>,
) -> Arc<MeritrankHandlers> {
  let auth = Arc::new(MeritrankAuth { verifier: password_verifier });
  let mut scram = ScramAuth::new(auth);
  scram.set_iterations(SCRAM_ITERATIONS);
  let startup = Arc::new(
    pgwire::api::auth::sasl::SASLAuthStartupHandler::new(Arc::new(
      DefaultServerParameterProvider::default(),
    ))
    .with_scram(scram),
  );

  Arc::new(MeritrankHandlers {
    query:   Arc::new(MeritrankQuery { processor }),
    startup,
  })
}

/// Returns `Ok(None)` when `MERITRANK_PG_PORT` is unset; otherwise requires
/// `MERITRANK_PG_PASSWORD` and spawns the listener task.
pub fn try_spawn_pg_listener(
  bind_address: &str,
  processor: Arc<MultiGraphProcessor>,
  cancel: CancellationToken,
) -> Result<
  Option<tokio::task::JoinHandle<Result<(), Box<dyn std::error::Error + Send + Sync>>>>,
  Box<dyn std::error::Error + Send + Sync>,
> {
  let port: u16 = match std::env::var("MERITRANK_PG_PORT") {
    Ok(v) => v.parse().map_err(|_| "MERITRANK_PG_PORT: invalid port")?,
    Err(_) => return Ok(None),
  };

  let password = std::env::var("MERITRANK_PG_PASSWORD").map_err(|_| {
    "MERITRANK_PG_PASSWORD is required when MERITRANK_PG_PORT is set"
  })?;
  if password.is_empty() {
    return Err("MERITRANK_PG_PASSWORD must not be empty".into());
  }

  let verifier = build_scram_verifier(&password)?;
  let url = format!("{bind_address}:{port}");
  let handlers = make_handlers(verifier, processor);

  let listener = match std::net::TcpListener::bind(&url) {
    Ok(l) => l,
    Err(e) => return Err(format!("PG listener bind {url}: {e}").into()),
  };
  listener.set_nonblocking(true)?;
  let listener = TcpListener::from_std(listener)?;

  log_verbose!("MeritRank PG wire listening on {}", url);

  let handle = tokio::spawn(async move { run_pg_listener(listener, handlers, cancel).await });

  Ok(Some(handle))
}

async fn run_pg_listener(
  listener: TcpListener,
  handlers: Arc<MeritrankHandlers>,
  cancel: CancellationToken,
) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
  loop {
    tokio::select! {
      _ = cancel.cancelled() => {
        log_verbose!("PG wire listener stopped.");
        break;
      }
      accept_result = listener.accept() => {
        let (stream, _) = accept_result?;
        if let Err(e) = stream.set_nodelay(true) {
          log_warning!("PG set_nodelay failed: {}", e);
        }
        let factory = handlers.clone();
        tokio::spawn(async move {
          if let Err(e) = process_socket(stream, None, factory).await {
            log_trace!("PG session ended: {:?}", e);
          }
        });
      }
    }
  }
  Ok(())
}

#[cfg(test)]
mod tests {
  use super::*;
  use tokio_util::bytes::Buf;

  /// Extract the text form produced by production `DataRowEncoder` + `float_field`.
  fn encoded_float8_text(v: f64) -> String {
    let schema = Arc::new(vec![float_field("weight")]);
    let mut enc = DataRowEncoder::new(schema);
    enc.encode_field(&Some(v)).expect("encode float");
    let row = enc.take_row();
    let mut data = row.data;
    let len = data.get_i32();
    assert!(len > 0, "expected non-null float field");
    let field = data.split_to(len as usize);
    std::str::from_utf8(&field)
      .expect("float8 text must be utf-8")
      .to_owned()
  }

  #[test]
  fn float8_datarow_encoder_roundtrip() {
    for v in [
      0.0,
      1.0,
      -1.5,
      1e-10,
      1e-45,
      f64::MIN_POSITIVE,
      2.2250738585072014e-308,
      123456789.0,
      0.1 + 0.2,
    ] {
      let s = encoded_float8_text(v);
      let back: f64 = s.parse().expect("parse float8 text");
      assert_eq!(back, v, "roundtrip for {v} (text={s})");
    }
  }

  #[test]
  fn pg_rpc_error_sqlstate_prefix() {
    let err = pg_rpc_error("SQLSTATE:22012:division by zero");
    match err {
      PgWireError::UserError(info) => {
        assert_eq!(info.code, "22012");
        assert_eq!(info.message, "division by zero");
      },
      _ => panic!("expected UserError"),
    }
  }

  #[test]
  fn pg_rpc_error_default_raise() {
    let err = pg_rpc_error("something failed");
    match err {
      PgWireError::UserError(info) => assert_eq!(info.code, "P0001"),
      _ => panic!("expected UserError"),
    }
  }
}