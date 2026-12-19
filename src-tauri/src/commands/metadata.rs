use crate::queue::{QueueMsg, WriteJob, WriteQueue};
use std::fmt::Write as FmtWrite;
use std::path::Path;

#[tauri::command]
pub async fn update_image_metadata(
    state: tauri::State<'_, WriteQueue>,
    path: String,
    rating: Option<u8>,
    tags: Vec<String>,
) -> Result<(), String> {
    state
        .0
        .send(QueueMsg::Write(WriteJob { path, rating, tags }))
        .await
        .map_err(|e| e.to_string())
}

pub fn write_xmp_sidecar(job: &WriteJob) -> Result<(), String> {
    let image_path = Path::new(&job.path);
    // The photo was deleted or moved since the edit: don't leave a stray sidecar.
    if !image_path.exists() {
        return Ok(());
    }
    let sidecar_path = image_path.with_extension("xmp");
    let tmp_path = image_path.with_extension("xmp.tmp");

    let xmp = build_xmp(job.rating, &job.tags);

    std::fs::write(&tmp_path, &xmp).map_err(|e| e.to_string())?;
    std::fs::rename(&tmp_path, &sidecar_path).map_err(|e| e.to_string())?;

    Ok(())
}

fn xml_escape(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for ch in s.chars() {
        match ch {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            '\'' => out.push_str("&apos;"),
            c => out.push(c),
        }
    }
    out
}

fn build_xmp(rating: Option<u8>, tags: &[String]) -> String {
    let mut body = String::new();

    if let Some(r) = rating {
        let _ = write!(body, "      <xmp:Rating>{r}</xmp:Rating>\n");
    }

    if !tags.is_empty() {
        body.push_str("      <dc:subject>\n        <rdf:Bag>\n");
        for tag in tags {
            let _ = write!(body, "          <rdf:li>{}</rdf:li>\n", xml_escape(tag));
        }
        body.push_str("        </rdf:Bag>\n      </dc:subject>\n");
    }

    format!(
        r#"<?xpacket begin="" id="W5M0MpCehiHzreSzNTczkc9d"?>
<x:xmpmeta xmlns:x="adobe:ns:meta/">
  <rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">
    <rdf:Description rdf:about=""
      xmlns:xmp="http://ns.adobe.com/xap/1.0/"
      xmlns:dc="http://purl.org/dc/elements/1.1/">
{body}    </rdf:Description>
  </rdf:RDF>
</x:xmpmeta><?xpacket end="w"?>"#
    )
}
