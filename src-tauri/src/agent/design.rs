//! The read-only design tools the MCP server shares with the DSH plugin.
//!
//! They parse the same Verilog/SystemVerilog the source pane does, so a model
//! and the viewer cannot disagree about a declaration. The tools take explicit
//! `paths`, a `dump` to find its companion RTL next to, or (when both are
//! absent) the waveform the window is showing; the dump is resolved by
//! `tools.rs` through a snapshot because only the webview knows it.

use serde_json::{json, Value};
use std::path::Path;
use wave_insight_companion as companion;
use wave_insight_lib::design::{DesignDb, Diagnostic, Severity, Span};

/// At most this many modules one answer lists.
const MODULE_LIMIT: usize = 400;
/// At most this many diagnostics one answer carries.
const DIAGNOSTIC_LIMIT: usize = 100;

/// The companion RTL next to a waveform, as absolute paths.
pub fn find_sources(dump: &str) -> Value {
    let found = companion::companion_sources(Path::new(dump));
    json!({
        "dump": dump,
        "paths": found,
        "count": found.len(),
    })
}

/// The module definitions, ports and instances of some sources.
pub fn modules(
    paths: Option<&[String]>,
    dump: Option<&str>,
    limit: Option<usize>,
) -> Result<Value, String> {
    let db = load_design(paths, dump)?;
    let all = db.modules();
    let limit = limit.unwrap_or(MODULE_LIMIT).clamp(1, MODULE_LIMIT);
    let modules: Vec<Value> = all.iter().take(limit).map(module_json).collect();
    Ok(json!({
        "files": db.files().iter().map(|file| file.display().to_string()).collect::<Vec<_>>(),
        "module_count": all.len(),
        "modules": modules,
        "truncated": all.len() > limit,
    }))
}

/// Where one hierarchical signal is declared, plus its drivers and loads.
pub fn declaration(
    paths: Option<&[String]>,
    dump: Option<&str>,
    signal: &str,
    top: Option<&str>,
) -> Result<Value, String> {
    let db = load_design(paths, dump)?;
    let top = match top_of(top, &db) {
        Some(top) => top,
        None => {
            let names: Vec<&str> = db
                .modules()
                .iter()
                .take(20)
                .map(|m| m.name.as_str())
                .collect();
            return Err(format!(
                "give `top` (the design has {} modules: {})",
                db.modules().len(),
                names.join(", ")
            ));
        }
    };
    let design = db.elaborate(&top);
    let found = match design.signal(signal) {
        Some(found) => found,
        None => {
            return Ok(json!({
                "signal": signal,
                "declared": false,
                "top": top,
                "diagnostics": design
                    .diagnostics()
                    .iter()
                    .take(DIAGNOSTIC_LIMIT)
                    .map(diagnostic_json)
                    .collect::<Vec<_>>(),
            }))
        }
    };
    Ok(json!({
        "signal": signal,
        "declared": true,
        "top": top,
        "declaration": span_json(&found.declaration),
        "location": span_text(&found.declaration),
        "module": found.module,
        "instance": found.instance,
        "kind": found.kind.as_str(),
        "direction": found.direction.map(|direction| direction.as_str()),
        "width": found.width,
        "drivers": found
            .drivers
            .iter()
            .map(|driver| json!({ "location": span_text(&driver.span), "bits": driver.bits }))
            .collect::<Vec<_>>(),
        "loads": found
            .loads
            .iter()
            .map(|load| json!({ "location": span_text(&load.span), "bits": load.bits }))
            .collect::<Vec<_>>(),
    }))
}

/// What the parser or the elaborator could not resolve.
pub fn diagnostics(
    paths: Option<&[String]>,
    dump: Option<&str>,
    top: Option<&str>,
) -> Result<Value, String> {
    let db = load_design(paths, dump)?;
    let mut entries: Vec<Value> = db.diagnostics().iter().map(diagnostic_json).collect();
    let top = top_of(top, &db);
    if let Some(ref top) = top {
        let design = db.elaborate(top);
        entries.extend(design.diagnostics().iter().map(diagnostic_json));
    }
    let total = entries.len();
    entries.truncate(DIAGNOSTIC_LIMIT);
    Ok(json!({
        "modules": db.modules().len(),
        "top": top,
        "count": total,
        "diagnostics": entries,
        "truncated": total > DIAGNOSTIC_LIMIT,
    }))
}

/// Resolve the source files a design command reads.
fn source_paths(paths: Option<&[String]>, dump: Option<&str>) -> Result<Vec<String>, String> {
    if let Some(items) = paths {
        let files: Vec<String> = items
            .iter()
            .map(|path| path.trim())
            .filter(|path| !path.is_empty())
            .map(str::to_owned)
            .collect();
        if files.is_empty() {
            return Err("paths was empty: give the .v/.sv files to read".to_owned());
        }
        return Ok(files);
    }
    if let Some(dump) = dump {
        let found = companion::companion_sources(Path::new(dump));
        if found.is_empty() {
            return Err(format!(
                "no companion RTL next to {dump}: looked for rtl/, generated/ or verilog/ in its directory and the two above it"
            ));
        }
        return Ok(found);
    }
    Err(
        "give paths (.v/.sv files) or dump (a waveform to find its companion RTL next to), or open a dump first"
            .to_owned(),
    )
}

/// Parse the requested sources into one database.
fn load_design(paths: Option<&[String]>, dump: Option<&str>) -> Result<DesignDb, String> {
    let paths = source_paths(paths, dump)?;
    let mut db = DesignDb::new();
    let mut unreadable = Vec::new();
    for path in &paths {
        if !db.add_file(path) && !Path::new(path).is_file() {
            unreadable.push(path.clone());
        }
    }
    if unreadable.len() == paths.len() {
        return Err(format!(
            "none of the sources could be read: {}",
            unreadable.join(", ")
        ));
    }
    Ok(db)
}

/// The module a design command elaborates: explicit top, else the only module,
/// else nothing (the caller then explains which names it could use).
fn top_of(top: Option<&str>, db: &DesignDb) -> Option<String> {
    if let Some(top) = top {
        let top = top.trim();
        if !top.is_empty() {
            return Some(top.to_owned());
        }
    }
    if db.modules().len() == 1 {
        return Some(db.modules()[0].name.clone());
    }
    None
}

fn port_json(port: &wave_insight_lib::design::PortDef) -> Value {
    json!({
        "name": port.name,
        "direction": port.direction.as_str(),
        "kind": port.kind.as_str(),
        "width": port.width,
        "line": port.span.start_line,
    })
}

fn module_json(module: &wave_insight_lib::design::ModuleDef) -> Value {
    json!({
        "name": module.name,
        "file": module.span.file.display().to_string(),
        "line": module.span.start_line,
        "ports": module.ports.iter().map(port_json).collect::<Vec<_>>(),
        "signals": module.signals.len(),
        "instances": module
            .instances
            .iter()
            .map(|instance| json!({ "name": instance.name, "module": instance.module }))
            .collect::<Vec<_>>(),
    })
}

fn span_json(span: &Span) -> Value {
    json!({
        "file": span.file.display().to_string(),
        "line": span.start_line,
        "col": span.start_col,
        "end_line": span.end_line,
        "end_col": span.end_col,
    })
}

fn span_text(span: &Span) -> String {
    format!(
        "{}:{}:{}",
        span.file.display(),
        span.start_line,
        span.start_col
    )
}

fn diagnostic_json(diagnostic: &Diagnostic) -> Value {
    json!({
        "severity": match diagnostic.severity {
            Severity::Error => "error",
            Severity::Warning => "warning",
            Severity::Info => "info",
        },
        "kind": diagnostic.kind.as_str(),
        "message": diagnostic.message,
        "span": diagnostic.span.as_ref().map(span_json),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    const DESIGN: &str = "module leaf(input logic a, output logic y);\n  assign y = a;\nendmodule\n\nmodule top(input logic clk, output logic y);\n  logic mid;\n  leaf u_leaf(.a(clk), .y(mid));\n  assign y = mid;\nendmodule\n";

    fn dir(tag: &str) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "wave-insight-mcp-design-{tag}-{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).expect("create the test directory");
        dir
    }

    #[test]
    fn modules_and_declarations_read_the_same_design() {
        let dir = dir("modules");
        let design = dir.join("design.sv");
        std::fs::write(&design, DESIGN).expect("write the design");
        let paths = vec![design.display().to_string()];

        let modules = modules(Some(&paths), None, None).expect("modules");
        assert_eq!(modules.get("module_count").and_then(Value::as_u64), Some(2));
        let top = modules["modules"]
            .as_array()
            .unwrap()
            .iter()
            .find(|module| module.get("name").and_then(Value::as_str) == Some("top"))
            .expect("top module");
        assert_eq!(top["ports"].as_array().unwrap().len(), 2);
        assert_eq!(top["instances"][0]["module"].as_str(), Some("leaf"));

        let found = declaration(Some(&paths), None, "top.u_leaf.y", Some("top")).expect("declare");
        assert_eq!(found.get("declared").and_then(Value::as_bool), Some(true));
        assert_eq!(
            found.get("instance").and_then(Value::as_str),
            Some("top.u_leaf")
        );
        let missing = declaration(Some(&paths), None, "top.nope", Some("top")).expect("miss");
        assert_eq!(
            missing.get("declared").and_then(Value::as_bool),
            Some(false)
        );
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn diagnostics_report_an_unresolved_name() {
        let dir = dir("diagnostics");
        let broken = dir.join("broken.sv");
        std::fs::write(
            &broken,
            "module top(input logic clk);\n  assign y = missing_name;\nendmodule\n",
        )
        .expect("write the broken design");
        let paths = vec![broken.display().to_string()];
        let answer = diagnostics(Some(&paths), None, Some("top")).expect("diagnostics");
        assert!(answer.get("count").and_then(Value::as_u64).unwrap_or(0) > 0);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn find_sources_scans_beside_the_dump() {
        let dir = dir("sources");
        let rtl = dir.join("rtl");
        std::fs::create_dir_all(&rtl).expect("create rtl");
        std::fs::write(rtl.join("design.sv"), DESIGN).expect("write the design");
        let dump = dir.join("wave.vcd");
        std::fs::write(&dump, b"not a waveform").expect("write the dump");
        let answer = find_sources(&dump.display().to_string());
        assert_eq!(answer.get("count").and_then(Value::as_u64), Some(1));
        let paths = answer["paths"].as_array().unwrap();
        assert!(paths[0].as_str().unwrap().ends_with("design.sv"));
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn a_request_without_sources_says_what_to_pass() {
        assert!(source_paths(None, None).is_err());
        assert!(source_paths(Some(&[]), None).is_err());
        let error = source_paths(None, Some("no/such/dump.vcd")).unwrap_err();
        assert!(error.contains("no companion RTL"), "{error}");
    }
}
