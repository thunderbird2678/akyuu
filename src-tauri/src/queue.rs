use std::collections::HashMap;
use std::time::Duration;
use tokio::sync::mpsc;
use tokio::time::sleep;

pub struct WriteJob {
    pub path: String,
    pub rating: Option<u8>,
    pub tags: Vec<String>,
}

pub struct WriteQueue(pub mpsc::Sender<WriteJob>);

pub async fn run_writer(mut rx: mpsc::Receiver<WriteJob>) {
    let mut pending: HashMap<String, WriteJob> = HashMap::new();

    loop {
        tokio::select! {
            msg = rx.recv() => match msg {
                Some(job) => { pending.insert(job.path.clone(), job); }
                None => break,
            },
            _ = sleep(Duration::from_millis(300)), if !pending.is_empty() => {
                for (_, job) in pending.drain() {
                    let _ = tokio::task::spawn_blocking(move || {
                        crate::commands::metadata::write_xmp_sidecar(&job)
                    }).await;
                }
            }
        }
    }
}
