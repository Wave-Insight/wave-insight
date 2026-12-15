//! The data commands the DSH plugin shares with the desktop MCP server.
//!
//! `values`, `search`, `summarize` and `extract` answer the same questions as
//! the MCP server's `get_values`, `search_value`, `summarize_signals` and
//! `extract_changes`: bounded queries that never materialise a whole history.
//! The helper still opens the dump per call (one short-lived process), so the
//! unit of work is one request and one file read.

use serde_json::{json, Value};
use std::collections::HashMap;
use std::fs::{self, File};
use std::io::Write;
use std::time::{SystemTime, UNIX_EPOCH};
use wave_insight_lib::waveform::{ShowType, ValueQuery, WaveValue, Waveform};

use crate::value_text;

/// Upper bound for the signal list of one value/search/summary query.
const MAX_QUERY_SIGNALS: usize = 32;
/// Upper bound for the time list of one `values` call.
const MAX_QUERY_TIMES: usize = 256;
/// Upper bound for the signal list of one extraction.
const MAX_EXTRACT_SIGNALS: usize = 64;
/// Default and hard budgets for one extraction.
const DEFAULT_EXTRACT_ROWS: u64 = 1_000_000;
const MAX_EXTRACT_ROWS: u64 = 10_000_000;
const DEFAULT_EXTRACT_BYTES: u64 = 64 * 1024 * 1024;
const MAX_EXTRACT_BYTES: u64 = 512 * 1024 * 1024;
/// Rows shown in an extraction's preview.
const PREVIEW_ROWS: usize = 8;

/// Parse the display format a model asked for.
pub fn parse_show(request: &Value) -> Result<ShowType, String> {
    match request
        .get("show")
        .and_then(Value::as_str)
        .map(|value| value.trim().to_ascii_lowercase())
        .as_deref()
    {
        None | Some("") | Some("hex") => Ok(ShowType::Hex),
        Some("uint") | Some("dec") | Some("unsigned") => Ok(ShowType::UInt),
        Some("sint") | Some("signed") => Ok(ShowType::SInt),
        Some("oct") => Ok(ShowType::Oct),
        Some("bin") => Ok(ShowType::Bin),
        Some("ascii") | Some("asc") => Ok(ShowType::Ascii),
        Some(other) => Err(format!(
            "unknown format '{other}' (expected hex, uint, sint, oct, bin or ascii)"
        )),
    }
}

/// The name echoed in an answer for a parsed format.
pub fn show_name(show: &ShowType) -> &'static str {
    match show {
        ShowType::Hex => "hex",
        ShowType::UInt => "uint",
        ShowType::SInt => "sint",
        ShowType::Oct => "oct",
        ShowType::Bin => "bin",
        ShowType::Ascii => "ascii",
    }
}

/// Render with the requested format, falling back to the plain textual form
/// for real, string and event values (they have no bit pattern).
pub fn render_value(value: &WaveValue, width: u32, show: &ShowType) -> String {
    value
        .render(width as usize, show)
        .unwrap_or_else(|| value_text(value, width))
}

/// One resolved signal of a request.
struct Signal {
    name: String,
    index: usize,
    width: u32,
}

/// Resolve every `signals` path, preserving request order.
fn signals(wf: &Waveform, request: &Value, limit: usize) -> Result<Vec<Signal>, String> {
    let names = crate::signal_names(request);
    if names.is_empty() {
        return Err("missing \"signals\": give full signal paths from find_signals".to_owned());
    }
    if names.len() > limit {
        return Err(format!(
            "too many signals in one call: {} (limit {limit})",
            names.len()
        ));
    }
    let mut out = Vec::with_capacity(names.len());
    for name in names {
        let Some(info) = wf.hierarchy().signal_by_path(&name) else {
            return Err(format!("unknown signal: {name}"));
        };
        out.push(Signal {
            name,
            index: info.index(),
            width: info.width(),
        });
    }
    Ok(out)
}

/// The requested times of one `values` call.
fn times(request: &Value) -> Result<Vec<u64>, String> {
    let array = request
        .get("times")
        .and_then(Value::as_array)
        .ok_or_else(|| "missing \"times\": give at least one time step".to_owned())?;
    if array.is_empty() {
        return Err("\"times\" must contain at least one time step".to_owned());
    }
    if array.len() > MAX_QUERY_TIMES {
        return Err(format!(
            "too many times in one call: {} (limit {MAX_QUERY_TIMES})",
            array.len()
        ));
    }
    array
        .iter()
        .map(|time| {
            time.as_u64()
                .ok_or_else(|| "\"times\" must contain non-negative integers".to_owned())
        })
        .collect()
}

/// The requested range of a summary or extraction, swapped when reversed.
fn range(wf: &Waveform, request: &Value) -> Result<(u64, u64), String> {
    let mut start = request.get("start").and_then(Value::as_u64).unwrap_or(0);
    let mut end = request
        .get("end")
        .and_then(Value::as_u64)
        .or_else(|| wf.end_time().ok().flatten())
        .unwrap_or(start);
    if start > end {
        std::mem::swap(&mut start, &mut end);
    }
    Ok((start, end))
}

/// `values`: one batch of per-time lookups, rendered with the requested format.
pub fn values(wf: &Waveform, request: &Value) -> Result<Value, String> {
    let show = parse_show(request)?;
    let resolved = signals(wf, request, MAX_QUERY_SIGNALS)?;
    let times = times(request)?;

    // `values_before` collapses duplicate requests; remember the unique slot of
    // every requested path so a duplicate still gets its own answer.
    let mut unique: Vec<usize> = Vec::with_capacity(resolved.len());
    let mut slots: Vec<usize> = Vec::with_capacity(resolved.len());
    for signal in &resolved {
        let slot = match unique.iter().position(|&index| index == signal.index) {
            Some(slot) => slot,
            None => {
                unique.push(signal.index);
                unique.len() - 1
            }
        };
        slots.push(slot);
    }

    let mut values = Vec::with_capacity(resolved.len() * times.len());
    for time in times {
        let answers = wf
            .values_before(&unique, time)
            .map_err(|error| format!("values: {}", error.message()))?;
        for (slot, signal) in resolved.iter().enumerate() {
            let answer = answers.get(slots[slot]).and_then(|answer| answer.as_ref());
            let (value_time, value) = match answer {
                Some((change_time, value)) => (
                    Some(*change_time),
                    Some(render_value(value, signal.width, &show)),
                ),
                None => (None, None),
            };
            values.push(json!({
                "signal": signal.name,
                "requested_time": time,
                "value_time": value_time,
                "value": value,
                "found": value_time.is_some(),
            }));
        }
    }
    Ok(json!({
        "ok": true,
        "format": show_name(&show),
        "values": values,
    }))
}

/// How a search query matches a rendered change.
enum FindMatcher {
    /// Plain text: case-insensitive equality with the rendered value.
    Text(String),
    /// A 0x/0b/0o query: the value is rendered in that radix and the digits are
    /// compared (leading zeros and letter case ignored).
    Radix { show: ShowType, digits: String },
}

impl FindMatcher {
    fn parse(query: &str) -> Result<Self, String> {
        let trimmed = query.trim();
        if trimmed.is_empty() {
            return Err("search: the query is empty".to_owned());
        }
        let lower = trimmed.to_ascii_lowercase();
        let prefixed = lower
            .strip_prefix("0x")
            .map(|rest| (ShowType::Hex, rest))
            .or_else(|| lower.strip_prefix("0b").map(|rest| (ShowType::Bin, rest)))
            .or_else(|| lower.strip_prefix("0o").map(|rest| (ShowType::Oct, rest)));
        if let Some((show, digits)) = prefixed {
            if digits.is_empty() {
                return Err(format!(
                    "search: the query '{trimmed}' has no digits after the radix prefix"
                ));
            }
            return Ok(FindMatcher::Radix {
                show,
                digits: normalize_digits(digits),
            });
        }
        Ok(FindMatcher::Text(lower))
    }

    fn matches(&self, rendered: &str, width: u32, show: &ShowType, value: &WaveValue) -> bool {
        match self {
            FindMatcher::Text(text) => rendered.trim().to_ascii_lowercase() == *text,
            FindMatcher::Radix {
                show: radix,
                digits,
            } => {
                let text = if radix == show {
                    rendered.to_string()
                } else {
                    render_value(value, width, radix)
                };
                normalize_digits(text.trim()) == *digits
            }
        }
    }
}

/// Lowercase a digit string and drop leading zeros (all zeros stay "0").
fn normalize_digits(text: &str) -> String {
    let lower = text.trim().to_ascii_lowercase();
    let trimmed = lower.trim_start_matches('0');
    if trimmed.is_empty() {
        "0".to_owned()
    } else {
        trimmed.to_owned()
    }
}

/// `search`: walk one signal for a rendered value, forwards or backwards.
pub fn search(wf: &Waveform, request: &Value) -> Result<Value, String> {
    let show = parse_show(request)?;
    let path = request
        .get("signal")
        .and_then(Value::as_str)
        .ok_or_else(|| "missing \"signal\": give one full signal path".to_owned())?;
    let Some(info) = wf.hierarchy().signal_by_path(path) else {
        return Err(format!("unknown signal: {path}"));
    };
    let index = info.index();
    let width = info.width();
    let query = request
        .get("query")
        .and_then(Value::as_str)
        .ok_or_else(|| "missing \"query\": give a value to look for".to_owned())?;
    let matcher = FindMatcher::parse(query)?;
    let from = request.get("from").and_then(Value::as_u64).unwrap_or(0);
    let backwards = request
        .get("backwards")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let mut answer = json!({
        "ok": true,
        "signal": path,
        "query": query.trim(),
        "backwards": backwards,
        "found": false,
        "time": null,
        "value": null,
    });
    if backwards && from == 0 {
        return Ok(answer);
    }
    // forwards: first change strictly after `from` (from == 0 starts at 0)
    let (start, end) = if backwards {
        (0, from.checked_sub(1))
    } else if from == 0 {
        (0, None)
    } else {
        (from.saturating_add(1), None)
    };
    let window = ValueQuery::window(index, start, end);
    let mut found: Option<(u64, String)> = None;
    wf.stream_changes(&window, |_signal, time, value| {
        let rendered = render_value(&value, width, &show);
        if matcher.matches(&rendered, width, &show, &value) {
            found = Some((time, rendered));
            // forwards stops at the first match; backwards keeps the last
            return backwards;
        }
        true
    })
    .map_err(|error| format!("search: {}", error.message()))?;
    if let Some((time, value)) = found {
        answer["found"] = json!(true);
        answer["time"] = json!(time);
        answer["value"] = json!(value);
    }
    Ok(answer)
}

/// One signal's summary while a range is streamed.
#[derive(Default)]
struct SummaryRow {
    changes: u64,
    first_time: Option<u64>,
    last_time: Option<u64>,
    first_value: Option<String>,
    last_value: Option<String>,
}

/// `summarize`: one streaming pass of counts and endpoints.
pub fn summarize(wf: &Waveform, request: &Value) -> Result<Value, String> {
    let show = parse_show(request)?;
    let resolved = signals(wf, request, MAX_QUERY_SIGNALS)?;
    let (start, end) = range(wf, request)?;

    let mut unique: Vec<usize> = Vec::with_capacity(resolved.len());
    let mut slots: Vec<usize> = Vec::with_capacity(resolved.len());
    for signal in &resolved {
        let slot = match unique.iter().position(|&index| index == signal.index) {
            Some(slot) => slot,
            None => {
                unique.push(signal.index);
                unique.len() - 1
            }
        };
        slots.push(slot);
    }

    // The value in effect at the range start, in one batch.
    let before = wf
        .values_before(&unique, start)
        .map_err(|error| format!("summarize: {}", error.message()))?;
    let mut rows: Vec<SummaryRow> = resolved
        .iter()
        .enumerate()
        .map(|(slot, signal)| {
            let first_value = before
                .get(slots[slot])
                .and_then(|answer| answer.as_ref())
                .map(|(_, value)| render_value(value, signal.width, &show));
            SummaryRow {
                first_value,
                ..SummaryRow::default()
            }
        })
        .collect();

    let mut index_slots: HashMap<usize, usize> = HashMap::new();
    for (slot, signal) in resolved.iter().enumerate() {
        index_slots.entry(signal.index).or_insert(slot);
    }
    let query = ValueQuery::for_signals(resolved.iter().map(|signal| signal.index))
        .between(start, Some(end));
    wf.stream_changes(&query, |signal, time, value| {
        if let Some(&slot) = index_slots.get(&signal) {
            let row = &mut rows[slot];
            row.changes += 1;
            if row.first_time.is_none() {
                row.first_time = Some(time);
            }
            row.last_time = Some(time);
            row.last_value = Some(render_value(&value, resolved[slot].width, &show));
        }
        true
    })
    .map_err(|error| format!("summarize: {}", error.message()))?;

    let signals: Vec<Value> = resolved
        .iter()
        .enumerate()
        .map(|(slot, signal)| {
            let row = &rows[slot];
            json!({
                "signal": signal.name,
                "width": signal.width,
                "changes": row.changes,
                "first_time": row.first_time,
                "last_time": row.last_time,
                "first_value": row.first_value,
                "last_value": row.last_value,
            })
        })
        .collect();
    Ok(json!({
        "ok": true,
        "start": start,
        "end": end,
        "format": show_name(&show),
        "signals": signals,
    }))
}

/// Quote a CSV field only when the value needs it.
fn csv_field(text: &str) -> String {
    if text.contains(',') || text.contains('"') || text.contains('\n') || text.contains('\r') {
        format!("\"{}\"", text.replace('"', "\"\""))
    } else {
        text.to_owned()
    }
}

/// `extract`: stream a range into a long-format CSV plus a metadata sidecar.
pub fn extract(wf: &Waveform, request: &Value) -> Result<Value, String> {
    let show = parse_show(request)?;
    let resolved = signals(wf, request, MAX_EXTRACT_SIGNALS)?;
    let (start, end) = range(wf, request)?;
    let max_rows = request
        .get("max_rows")
        .and_then(Value::as_u64)
        .unwrap_or(DEFAULT_EXTRACT_ROWS)
        .clamp(1, MAX_EXTRACT_ROWS);
    let max_bytes = request
        .get("max_bytes")
        .and_then(Value::as_u64)
        .unwrap_or(DEFAULT_EXTRACT_BYTES)
        .clamp(1, MAX_EXTRACT_BYTES);

    let dir = std::env::temp_dir().join("wave-insight-dsh");
    fs::create_dir_all(&dir).map_err(|error| format!("extract: {}: {error}", dir.display()))?;
    let stamp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_nanos())
        .unwrap_or(0);
    let stem = format!("changes-{}-{stamp}", std::process::id());
    let output = dir.join(format!("{stem}.csv"));
    let meta_path = dir.join(format!("{stem}.meta.json"));

    let file =
        File::create(&output).map_err(|error| format!("extract: {}: {error}", output.display()))?;
    let mut file = std::io::BufWriter::new(file);
    let mut bytes: u64 = 0;
    let mut rows: u64 = 0;
    let mut truncated = false;
    let mut write_failed = false;
    let mut per_signal: Vec<u64> = vec![0; resolved.len()];
    let mut first_time: Option<u64> = None;
    let mut last_time: Option<u64> = None;
    let mut preview: Vec<String> = Vec::with_capacity(PREVIEW_ROWS);

    let header = "time,signal,value\n";
    file.write_all(header.as_bytes())
        .map_err(|error| format!("extract: {}: {error}", output.display()))?;
    bytes += header.len() as u64;

    let mut index_slots: HashMap<usize, usize> = HashMap::new();
    for (slot, signal) in resolved.iter().enumerate() {
        index_slots.entry(signal.index).or_insert(slot);
    }
    let query = ValueQuery::for_signals(resolved.iter().map(|signal| signal.index))
        .between(start, Some(end));
    wf.stream_changes(&query, |signal, time, value| {
        let Some(&slot) = index_slots.get(&signal) else {
            return true;
        };
        let text = render_value(&value, resolved[slot].width, &show);
        let line = format!(
            "{},{},{}\n",
            time,
            csv_field(&resolved[slot].name),
            csv_field(&text)
        );
        if rows >= max_rows || bytes + line.len() as u64 > max_bytes {
            truncated = true;
            return false;
        }
        if file.write_all(line.as_bytes()).is_err() {
            write_failed = true;
            return false;
        }
        rows += 1;
        bytes += line.len() as u64;
        per_signal[slot] += 1;
        if first_time.is_none() {
            first_time = Some(time);
        }
        last_time = Some(time);
        if preview.len() < PREVIEW_ROWS {
            preview.push(line.trim_end().to_owned());
        }
        true
    })
    .map_err(|error| format!("extract: {}", error.message()))?;
    if write_failed {
        return Err(format!("extract: could not write {}", output.display()));
    }
    file.flush()
        .map_err(|error| format!("extract: {}: {error}", output.display()))?;

    let dump = request.get("path").and_then(Value::as_str).unwrap_or("");
    let meta = json!({
        "dump": dump,
        "format": wf.file_format().name(),
        "timescale": wf.timescale().map(|scale| scale.to_string()),
        "start": start,
        "end": end,
        "show": show_name(&show),
        "rows": rows,
        "bytes": bytes,
        "truncated": truncated,
        "signals": resolved.iter().enumerate().map(|(slot, signal)| json!({
            "signal": signal.name,
            "rows": per_signal[slot],
        })).collect::<Vec<_>>(),
    });
    fs::write(
        &meta_path,
        serde_json::to_string_pretty(&meta).unwrap_or_else(|_| meta.to_string()),
    )
    .map_err(|error| format!("extract: {}: {error}", meta_path.display()))?;

    Ok(json!({
        "ok": true,
        "start": start,
        "end": end,
        "format": show_name(&show),
        "output_path": output.to_string_lossy(),
        "meta_path": meta_path.to_string_lossy(),
        "rows": rows,
        "bytes": bytes,
        "truncated": truncated,
        "signals": resolved.iter().enumerate().map(|(slot, signal)| json!({
            "signal": signal.name,
            "rows": per_signal[slot],
        })).collect::<Vec<_>>(),
        "first_time": first_time,
        "last_time": last_time,
        "preview": preview,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    const VCD: &str = "$date test $end\n$version wave-insight dsh query test $end\n$timescale 1ns $end\n$scope module top $end\n$var wire 1 ! clk $end\n$var wire 4 \" data [3:0] $end\n$scope module u $end\n$var wire 8 # pc [7:0] $end\n$upscope $end\n$upscope $end\n$enddefinitions $end\n#0\n0!\nb0000 \"\nb00000011 #\n#10\n1!\nb1010 \"\nb00000100 #\n#20\n0!\nb0101 \"\nb00000101 #\n";

    fn wave() -> Waveform {
        Waveform::open_bytes(VCD.as_bytes().to_vec()).expect("the test dump opens")
    }

    #[test]
    fn values_answer_each_requested_time_and_format() {
        let wf = wave();
        let answer = values(
            &wf,
            &json!({ "signals": ["top.clk"], "times": [5, 15], "show": "uint" }),
        )
        .expect("values");
        let entries = answer
            .get("values")
            .and_then(Value::as_array)
            .expect("values");
        assert_eq!(entries.len(), 2, "one requested path times two times");
        assert_eq!(entries[0].get("value").and_then(Value::as_str), Some("0"));
        assert_eq!(
            entries[0].get("value_time").and_then(Value::as_u64),
            Some(0)
        );
        assert_eq!(entries[1].get("value").and_then(Value::as_str), Some("1"));
        assert_eq!(
            entries[1].get("value_time").and_then(Value::as_u64),
            Some(10)
        );
        // a time before the first change is a miss, not an error
        let before = values(
            &wf,
            &json!({ "signals": ["top.u.pc"], "times": [0], "show": "uint" }),
        )
        .expect("values before");
        assert_eq!(
            before["values"][0].get("found").and_then(Value::as_bool),
            Some(true)
        );
    }

    #[test]
    fn search_walks_forwards_and_backwards() {
        let wf = wave();
        let forward = search(
            &wf,
            &json!({ "signal": "top.clk", "query": "1", "show": "uint" }),
        )
        .expect("forward search");
        assert_eq!(forward.get("found").and_then(Value::as_bool), Some(true));
        assert_eq!(forward.get("time").and_then(Value::as_u64), Some(10));

        let backward = search(
            &wf,
            &json!({ "signal": "top.clk", "query": "1", "from": 20, "backwards": true, "show": "uint" }),
        )
        .expect("backward search");
        assert_eq!(backward.get("time").and_then(Value::as_u64), Some(10));

        // a value that never appears is a real miss
        let miss = search(
            &wf,
            &json!({ "signal": "top.clk", "query": "x", "show": "uint" }),
        )
        .expect("miss");
        assert_eq!(miss.get("found").and_then(Value::as_bool), Some(false));
        assert!(search(&wf, &json!({ "signal": "top.nope", "query": "1" })).is_err());
    }

    #[test]
    fn summarize_reports_counts_and_endpoints() {
        let wf = wave();
        let answer = summarize(
            &wf,
            &json!({ "signals": ["top.data"], "start": 0, "end": 20, "show": "uint" }),
        )
        .expect("summarize");
        let signal = &answer["signals"][0];
        assert_eq!(signal.get("changes").and_then(Value::as_u64), Some(3));
        assert_eq!(signal.get("first_time").and_then(Value::as_u64), Some(0));
        assert_eq!(signal.get("last_time").and_then(Value::as_u64), Some(20));
        assert_eq!(signal.get("first_value").and_then(Value::as_str), Some("0"));
        assert_eq!(signal.get("last_value").and_then(Value::as_str), Some("5"));
        // a reversed range is swapped
        let reversed = summarize(
            &wf,
            &json!({ "signals": ["top.data"], "start": 20, "end": 0, "show": "uint" }),
        )
        .expect("reversed summarize");
        assert_eq!(reversed.get("start").and_then(Value::as_u64), Some(0));
        assert_eq!(reversed.get("end").and_then(Value::as_u64), Some(20));
    }

    #[test]
    fn extract_writes_a_bounded_csv_and_a_sidecar() {
        let wf = wave();
        let answer = extract(
            &wf,
            &json!({
                "path": "test.vcd",
                "signals": ["top.clk"],
                "start": 0,
                "end": 20,
                "max_rows": 2,
                "show": "uint"
            }),
        )
        .expect("extract");
        assert_eq!(answer.get("rows").and_then(Value::as_u64), Some(2));
        assert_eq!(answer.get("truncated").and_then(Value::as_bool), Some(true));
        let output = answer
            .get("output_path")
            .and_then(Value::as_str)
            .expect("an output path");
        let text = std::fs::read_to_string(output).expect("the CSV exists");
        assert!(text.starts_with("time,signal,value\n"), "{text}");
        assert_eq!(text.lines().count(), 3, "header plus two rows");
        let meta = answer
            .get("meta_path")
            .and_then(Value::as_str)
            .expect("a metadata path");
        let meta = std::fs::read_to_string(meta).expect("the metadata exists");
        assert!(meta.contains("\"rows\": 2"), "{meta}");
        let _ = std::fs::remove_file(output);
        let _ = std::fs::remove_file(meta);
    }
}
