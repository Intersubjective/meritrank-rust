use meritrank_service::pg_server::try_spawn_pg_listener;
use meritrank_service::processor_stats::ProcessorStats;
use meritrank_service::request_handler::run_server;
use meritrank_service::settings::load_from_env_checked;
use meritrank_service::state_manager::MultiGraphProcessor;
use meritrank_service::utils::log::{init_log_cmd_from_env, *};

use tokio_util::sync::CancellationToken;

use std::{error::Error, sync::Arc};

/// Max samples to keep when stats collection is enabled (env MERITRANK_COLLECT_STATS).
const DEFAULT_STATS_MAX_SAMPLES: usize = 50_000;

#[tokio::main]
async fn main() -> Result<(), Box<dyn Error + Send + Sync>> {
  init_log_cmd_from_env();
  let _ = ctrlc::set_handler(move || {
    println!();
    std::process::exit(0);
  });

  log_info!("MeritRank Service");

  let settings = match load_from_env_checked() {
    Ok(s) => s,
    Err(e) => {
      log_error!("Invalid settings: {}", e);
      std::process::exit(2);
    },
  };

  let processor = if settings.collect_stats {
    let stats = Arc::new(ProcessorStats::new(DEFAULT_STATS_MAX_SAMPLES));
    Arc::new(MultiGraphProcessor::new_with_stats(settings.clone(), stats))
  } else {
    Arc::new(MultiGraphProcessor::new(settings.clone()))
  };

  let running = CancellationToken::new();

  let pg_task = try_spawn_pg_listener(
    &settings.server_address,
    Arc::clone(&processor),
    running.clone(),
  )
  .map_err(|e| {
    log_error!("{}", e);
    e
  })?;

  let bin_server = run_server(settings, processor, running.clone());

  tokio::select! {
    r = bin_server => {
      r.map_err(|e| -> Box<dyn Error + Send + Sync> { format!("{e}").into() })?;
    }
    r = pg_listener_join(pg_task) => {
      r?;
    }
  }

  Ok(())
}

async fn pg_listener_join(
  task: Option<tokio::task::JoinHandle<Result<(), Box<dyn Error + Send + Sync>>>>,
) -> Result<(), Box<dyn Error + Send + Sync>> {
  let Some(task) = task else {
    std::future::pending::<()>().await;
    unreachable!();
  };
  task.await.map_err(|e| -> Box<dyn Error + Send + Sync> { e.into() })?
}
