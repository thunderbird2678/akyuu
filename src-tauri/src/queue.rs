use std::collections::HashMap;
use std::time::Duration;
use tokio::sync::{mpsc, oneshot};
use tokio::time::sleep;

pub struct WriteJob {
    pub path: String,
    pub rating: Option<u8>,
    pub tags: Vec<String>,
}

pub enum QueueMsg {
    Write(WriteJob),
    /*
     * Write everything pending now and reply when done. Deleting or restoring
     * a photo flushes first: otherwise a rating set just before the delete
     * would land 300ms later as a sidecar at the photo's old location.
     */
    Flush(oneshot::Sender<()>),
}

pub struct WriteQueue(pub mpsc::Sender<QueueMsg>);

impl WriteQueue {
    pub async fn flush(&self) {
        let (tx, rx) = oneshot::channel();
        if self.0.send(QueueMsg::Flush(tx)).await.is_ok() {
            let _ = rx.await;
        }
    }
}

async fn drain(pending: &mut HashMap<String, WriteJob>) {
    for (_, job) in pending.drain() {
        let _ = tokio::task::spawn_blocking(move || {
            crate::commands::metadata::write_xmp_sidecar(&job)
        })
        .await;
    }
}

pub async fn run_writer(mut rx: mpsc::Receiver<QueueMsg>) {
    let mut pending: HashMap<String, WriteJob> = HashMap::new();

    loop {
        tokio::select! {
            msg = rx.recv() => match msg {
                Some(QueueMsg::Write(job)) => { pending.insert(job.path.clone(), job); }
                Some(QueueMsg::Flush(done)) => {
                    drain(&mut pending).await;
                    let _ = done.send(());
                }
                None => break,
            },
            _ = sleep(Duration::from_millis(300)), if !pending.is_empty() => {
                drain(&mut pending).await;
            }
        }
    }
}
