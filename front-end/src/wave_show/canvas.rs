//! The wave body: one `<canvas>`, only the rows in view, only the changes in
//! view.
//!
//! Everything here is a pure function of [`Frame`]: the component measures the
//! DOM, decides which rows are visible and hands them over. No allocations per
//! row, no per-row DOM nodes, and a redraw costs one `stroke()` per row plus the
//! labels that actually fit.

use wasm_bindgen::{JsCast, JsValue};
use web_sys::{CanvasRenderingContext2d, HtmlCanvasElement};

use wave_insight_lib::waveform::ShowType;
use wave_insight_lib::waveform::{BitValue, WaveValue};

use crate::wave_show::geometry::{crisp, Time, View, ROW_HEIGHT};
use crate::wave_show::util::signal_things::{RowKind, RowValues, SignalItem};
use crate::wave_show::util::value_tone::{self, ValueTone};
use crate::wave_show::Settings;

/// Palette, mirrored from `:root` in `styles.css`.
///
/// The canvas cannot use css variables, so the handful of colours it needs live
/// here; when a token in `styles.css` changes, change it here too. Only the row
/// colour comes from the row's own [`Settings`].
mod palette {
    pub const WAVE_BG: &str = "#0d1218";
    pub const GRID: &str = "#18212c";
    pub const SEPARATOR: &str = "#18202b";
    pub const ZEBRA: &str = "rgba(255, 255, 255, 0.012)";
    pub const CHOSEN: &str = "rgba(76, 194, 255, 0.10)";
    pub const CURSOR_A: &str = "#ffd166";
    pub const CURSOR_B: &str = "#dbe6f5";
    /// X-like unknown states; mirrored by `--state-x` in styles.css.
    pub const STATE_X: &str = "#ff5c6c";
    /// High-impedance states; mirrored by `--state-z` in styles.css.
    pub const STATE_Z: &str = "#ffd166";
    pub const TEXT: &str = "#9aa8bb";
    pub const MUTED: &str = "#2a3444";
    pub const DRAG: &str = "rgba(76, 194, 255, 0.14)";
}

/// The monospace stack used for value labels, matching `--font-mono`.
const FONT: &str =
    "10.5px \"Cascadia Code\", \"JetBrains Mono\", \"SF Mono\", Menlo, Consolas, monospace";
/// Stroke width of a waveform, in css pixels.
const WAVE_LINE: f64 = 1.6;
/// Stroke width of a comparison series: thinner than the base, so an overlapped
/// edge still shows which line is which.
const SERIES_LINE: f64 = 1.2;
/// How much one extra bus band is inset inside the row, in css pixels per
/// series: several bands stay visible inside one 30 px row.
const SERIES_INSET: f64 = 1.5;
/// Bus rails are drawn slightly thinner than the digital step line.
const BUS_LINE: f64 = 1.2;
/// Width of the diagonal that joins two bus values, in css pixels. A bus
/// segment is a hexagon whose ends are cut at this angle, so consecutive values
/// meet in a point on the row's middle line instead of a vertical edge; that is
/// the usual "bus band" look (and what the user asked for: no straight up and
/// down edges on multi bit signals).
const BUS_SLANT: f64 = 4.0;
/// Vertical padding inside a 30 px row.
const ROW_PAD: f64 = 6.0;

/// One redraw worth of geometry and state.
pub struct Frame<'a> {
    /// Zoom/pan state.
    pub view: View,
    /// Surface size in css pixels (the canvas covers the wave area only).
    pub width: f64,
    pub height: f64,
    /// Pixels the row list is scrolled up.
    pub scroll_top: f64,
    /// Visible rows, top to bottom: `(row index, row)`.
    pub rows: &'a [(usize, &'a SignalItem)],
    /// Time axis ticks that carry a label, so the grid lines up with the ruler.
    pub grid: &'a [(f64, i64)],
    pub cursor1: Option<i32>,
    pub cursor2: Option<i32>,
    /// Drag-to-zoom preview band, in surface pixels.
    pub drag: Option<(f64, f64)>,
    /// Last time stamp the dump has, when the format knows it (VCD/FST do, GHW
    /// does not). The rows stop drawing here: a value must not look as if it
    /// went on forever past the end of the trace.
    pub trace_end: Option<i64>,
    /// `window.devicePixelRatio`.
    pub dpr: f64,
}

/// What one redraw did, for the debug hook and for the QA harness.
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct PaintStats {
    /// Rows that were drawn.
    pub rows: usize,
    /// Value changes that were visited after the per pixel decimation.
    pub changes: usize,
    /// Bus segments drawn as bands (diagonal joins) instead of step edges.
    pub bands: usize,
    /// Rows drawn as an analog polyline instead of a digital one.
    pub analog: usize,
    /// Value labels drawn inside bus bands (Wave 18 QA seam).
    pub labels: usize,
    /// Labels drawn with a trailing ellipsis because the band was too narrow.
    pub labels_truncated: usize,
    /// Labels skipped because not even the ellipsis fitted in the band.
    pub labels_hidden: usize,
    /// Extra traces drawn from comparison dumps (one per drawn series, per row).
    /// The QA harness asserts it.
    pub series: usize,
}

/// Paint `frame` into `canvas`.
///
/// The backing store is sized in device pixels (device pixel ratio aware) while
/// all coordinates below are css pixels, so lines stay 1 device pixel wide on a
/// hidpi screen.
pub fn paint(canvas: &HtmlCanvasElement, frame: &Frame<'_>) -> PaintStats {
    let mut stats = PaintStats::default();
    // every frame replaces the label record the QA seam reads
    LAST_LABELS.with(|labels| labels.borrow_mut().clear());
    let dpr = if frame.dpr.is_finite() && frame.dpr > 0.0 {
        frame.dpr
    } else {
        1.0
    };
    let width = if frame.width.is_finite() {
        frame.width.max(0.0)
    } else {
        0.0
    };
    let height = if frame.height.is_finite() {
        frame.height.max(0.0)
    } else {
        0.0
    };
    let pixel_width = (width * dpr).round() as u32;
    let pixel_height = (height * dpr).round() as u32;
    if pixel_width == 0 || pixel_height == 0 {
        return stats;
    }
    //resizing clears the canvas, so only do it when the size really changed
    if canvas.width() != pixel_width {
        canvas.set_width(pixel_width);
    }
    if canvas.height() != pixel_height {
        canvas.set_height(pixel_height);
    }
    let Some(context) = context_of(canvas) else {
        return stats;
    };
    //all following coordinates are css pixels
    let _ = context.set_transform(dpr, 0.0, 0.0, dpr, 0.0, 0.0);

    context.set_fill_style_str(palette::WAVE_BG);
    context.fill_rect(0.0, 0.0, width, height);

    draw_grid(&context, frame, dpr, height);
    draw_rows(&context, frame, dpr, width, height, &mut stats);
    if let Some((from, to)) = frame.drag {
        draw_band(&context, from, to, width, height);
    }
    draw_cursors(&context, frame, dpr, width, height);

    stats
}

fn context_of(canvas: &HtmlCanvasElement) -> Option<CanvasRenderingContext2d> {
    canvas
        .get_context("2d")
        .ok()
        .flatten()
        .and_then(|context| context.dyn_into::<CanvasRenderingContext2d>().ok())
}

fn draw_grid(context: &CanvasRenderingContext2d, frame: &Frame<'_>, dpr: f64, height: f64) {
    context.set_stroke_style_str(palette::GRID);
    context.set_line_width(1.0);
    context.begin_path();
    for &(x, _) in frame.grid {
        let x = crisp(x, dpr);
        if x < -1.0 || x > frame.width + 1.0 {
            continue;
        }
        context.move_to(x, 0.0);
        context.line_to(x, height);
    }
    context.stroke();
}

fn draw_rows(
    context: &CanvasRenderingContext2d,
    frame: &Frame<'_>,
    dpr: f64,
    width: f64,
    height: f64,
    stats: &mut PaintStats,
) {
    for &(row_index, item) in frame.rows {
        let top = row_index as f64 * ROW_HEIGHT - frame.scroll_top;
        if top > height || top + ROW_HEIGHT < 0.0 {
            continue;
        }
        stats.rows += 1;

        if row_index % 2 == 1 {
            context.set_fill_style_str(palette::ZEBRA);
            context.fill_rect(0.0, top, width, ROW_HEIGHT);
        }
        if item.choose {
            context.set_fill_style_str(palette::CHOSEN);
            context.fill_rect(0.0, top, width, ROW_HEIGHT);
        }

        let separator = crisp(top + ROW_HEIGHT - 1.0, dpr);
        context.set_stroke_style_str(palette::SEPARATOR);
        context.set_line_width(1.0);
        context.begin_path();
        context.move_to(0.0, separator);
        context.line_to(width, separator);
        context.stroke();

        match item.values.kind() {
            RowKind::Empty if item.drawn_series().next().is_none() => {
                draw_no_data(context, top, width)
            }
            // analog mode replaces both the digital step and the bus band; the
            // comparison series are drawn on the same vertical scale, so the
            // traces can be compared
            _ if item.setting.analog_active => {
                draw_analog_row(context, frame, item, top, width, dpr, stats)
            }
            RowKind::Bool => draw_bool_row(context, frame, item, top, width, dpr, stats),
            RowKind::Bits => draw_bus_row(context, frame, item, top, width, dpr, stats),
            // the base dump lacks the signal but a member has it: no base line,
            // only the member's trace below
            RowKind::Empty => {}
        }
        draw_series(context, frame, item, top, width, dpr, stats);
    }
}

/// Draw every comparison series of one row, on top of the base trace.
///
/// The base is drawn first (in the row's own colour), then each member in its
/// slot colour, later slots on top. The shapes follow the base's: a 1-bit step,
/// a bus band outline or an analog polyline. Two rules keep overlapped traces
/// readable:
///
/// * the 1-bit step is a thinner line ([`SERIES_LINE`]) so the base still shows
///   through where the two disagree;
/// * a bus band is an *outline* (stroke only, no labels) inset by
///   [`SERIES_INSET`] per extra series, so several bands sit inside one row
///   instead of hiding each other.
fn draw_series(
    context: &CanvasRenderingContext2d,
    frame: &Frame<'_>,
    item: &SignalItem,
    top: f64,
    width: f64,
    dpr: f64,
    stats: &mut PaintStats,
) {
    // the analog scale is shared by the base and every series, so the traces
    // are comparable; a row whose traces have no number at all draws nothing
    let analog = item.setting.analog_active;
    let scale = if analog {
        let mut values: Vec<&RowValues> = vec![&item.values];
        values.extend(item.drawn_series().map(|series| &series.values));
        analog_scale(values, &item.setting)
    } else {
        None
    };
    for (index, series) in item.drawn_series().enumerate() {
        let color = color_string_of(series.color);
        let inset = SERIES_INSET * (index + 1) as f64;
        if analog {
            let Some(scale) = scale else { continue };
            draw_analog_trace(
                context,
                frame,
                &series.values,
                &color,
                &item.setting,
                scale,
                top,
                width,
                dpr,
                stats,
            );
            stats.series += 1;
            continue;
        }
        if series.is_bool || series.values.kind() == RowKind::Bool {
            draw_bool_trace(
                context,
                frame,
                &series.values,
                &color,
                SERIES_LINE,
                top,
                width,
                dpr,
                stats,
            );
            stats.series += 1;
            continue;
        }
        if series.values.kind() == RowKind::Bits {
            let band = Band::inset(top, inset);
            draw_bus_trace(
                context,
                frame,
                &series.values,
                &color,
                &band,
                item.format_width(),
                1.0,
                // no value labels for extra series: the labels stay the base's
                false,
                width,
                dpr,
                stats,
            );
            stats.series += 1;
        }
    }
}

/// A row that has no values: one muted line, so the row keeps its place.
fn draw_no_data(context: &CanvasRenderingContext2d, top: f64, width: f64) {
    context.set_stroke_style_str(palette::MUTED);
    context.set_line_width(1.0);
    let y = crisp(top + ROW_HEIGHT / 2.0, 1.0);
    context.begin_path();
    context.move_to(0.0, y);
    context.line_to(width, y);
    context.stroke();
}

/// Where the trace stops on this surface, in css pixels.
///
/// The end of the dump, clamped to the surface; `width` when the format does not
/// report a time range, which keeps GHW drawing exactly as before. The rows use
/// it instead of `width` for their last segment, so the last value is not held
/// over the empty area right of the trace.
fn trace_end_x(frame: &Frame<'_>, width: f64) -> f64 {
    match frame.trace_end {
        Some(end) => frame.view.x_of(end.max(0) as Time).clamp(0.0, width),
        None => width,
    }
}

fn bool_level(value: &WaveValue, top: f64) -> f64 {
    let high = top + ROW_PAD;
    let low = top + ROW_HEIGHT - ROW_PAD;
    let mid = top + ROW_HEIGHT / 2.0;
    match value.as_bits().and_then(|bits| bits.single_bit()) {
        Some(BitValue::Zero) | Some(BitValue::L) => low,
        Some(BitValue::One) | Some(BitValue::H) => high,
        //`x`/`z`/`u`/`w`/`-` sit on the middle line, like the old svg renderer
        _ => mid,
    }
}

fn draw_bool_row(
    context: &CanvasRenderingContext2d,
    frame: &Frame<'_>,
    item: &SignalItem,
    top: f64,
    width: f64,
    dpr: f64,
    stats: &mut PaintStats,
) {
    draw_bool_trace(
        context,
        frame,
        &item.values,
        &color_string(&item.setting),
        WAVE_LINE,
        top,
        width,
        dpr,
        stats,
    );
}

/// One digital step trace: the base row at [`WAVE_LINE`], a comparison series a
/// little thinner so an overlapped edge stays readable.
#[allow(clippy::too_many_arguments)]
fn draw_bool_trace(
    context: &CanvasRenderingContext2d,
    frame: &Frame<'_>,
    values: &RowValues,
    color: &str,
    line_width: f64,
    top: f64,
    width: f64,
    dpr: f64,
    stats: &mut PaintStats,
) {
    let (start, end) = frame.view.window(width);
    context.set_line_width(line_width);
    context.set_line_join("round");

    let initial = values.value_at(start);
    let mut level = initial
        .map(|value| bool_level(value, top))
        .unwrap_or(f64::NAN);
    let mut tone = initial.map(value_tone::of).unwrap_or(ValueTone::Known);
    let mut started = !level.is_nan();

    context.begin_path();
    if started {
        // Known steps use the row's colour; X-like and high-Z steps change the
        // stroke colour (and start a new path) at the transition into them.
        context.set_stroke_style_str(tone_color(tone, color));
        context.move_to(0.0, level);
    }
    values.for_each_change(start, end, &frame.view, width, |x, value| {
        stats.changes += 1;
        // Paint the edge on the same crisp device column as the cursor line
        // (see `geometry::crisp`). A cursor placed on a change then sits
        // centred on the 1-bit edge instead of one column to its right,
        // which is what made the levels look misaligned: the opaque cursor
        // covered the right half of the 1.6 px edge and left the left half
        // visible. Bus bands looked fine because their diagonals leave ink
        // on both sides.
        let x = crisp(x, dpr);
        let next_level = bool_level(value, top);
        let next_tone = value_tone::of(value);
        if started {
            context.line_to(x, level);
            if next_tone == tone {
                context.line_to(x, next_level);
            } else {
                // Close the old segment at its level, then start the new tone
                // on the vertical edge so the colour change happens exactly at
                // the transition column.
                context.stroke();
                context.begin_path();
                context.set_stroke_style_str(tone_color(next_tone, color));
                context.move_to(x, level);
                context.line_to(x, next_level);
            }
        } else {
            // no value before the window: this change defines the first level
            context.begin_path();
            context.set_stroke_style_str(tone_color(next_tone, color));
            context.move_to(0.0, next_level);
            started = true;
        }
        level = next_level;
        tone = next_tone;
    });
    if started {
        context.line_to(trace_end_x(frame, width), level);
        context.stroke();
    }
}

fn draw_bus_row(
    context: &CanvasRenderingContext2d,
    frame: &Frame<'_>,
    item: &SignalItem,
    top: f64,
    width: f64,
    dpr: f64,
    stats: &mut PaintStats,
) {
    draw_bus_trace(
        context,
        frame,
        &item.values,
        &color_string(&item.setting),
        &Band::row(top),
        item.format_width(),
        BUS_LINE,
        true,
        width,
        dpr,
        stats,
    );
}

/// One bus band trace.
///
/// `labels` decides whether the segment values are printed: the base row always
/// prints them, a comparison series never does (several overlapping label sets
/// would be unreadable), so the band is an outline only.
#[allow(clippy::too_many_arguments)]
fn draw_bus_trace(
    context: &CanvasRenderingContext2d,
    frame: &Frame<'_>,
    values: &RowValues,
    color: &str,
    band: &Band,
    format_width: usize,
    line_width: f64,
    labels: bool,
    width: f64,
    dpr: f64,
    stats: &mut PaintStats,
) {
    let (start, end) = frame.view.window(width);
    let setting = Settings::new();

    context.set_line_width(line_width);
    // the diagonal joins look wrong with the default miter of a thin line
    context.set_line_join("round");
    // One path per run of the same tone: known bands use `color`, X-like bands
    // are red and high-impedance bands are yellow.
    let mut bands = BandStroke::new(context, color, line_width);

    // The value in effect at the left edge; `None` before the history starts.
    let mut current = values.value_at(start);
    // Where the band of `current` begins, in surface pixels.
    let mut segment_start = 0.0f64;

    values.for_each_change(start, end, &frame.view, width, |x, value| {
        stats.changes += 1;
        // one crisp column per change, shared with the cursor lines (see
        // `geometry::crisp`): the band joins and the cursor sit on the
        // same device column, so a cursor placed on a transition is centred
        let x = crisp(x, dpr);
        let Some(previous) = current else {
            // the history starts inside the window: this is the first band
            current = Some(value);
            segment_start = x;
            return;
        };
        if *previous == *value {
            // a delta cycle or an explicit re-assignment: one band, no
            // transition edge
            return;
        }
        let tone = value_tone::of(previous);
        bands.add(band, segment_start, x, segment_start <= 0.0, false, tone);
        stats.bands += 1;
        if labels {
            label_segment(
                context,
                previous,
                tone,
                &setting,
                format_width,
                segment_start,
                x,
                band.upper,
                band.lower,
                stats,
            );
        }
        current = Some(value);
        segment_start = x;
    });
    if let Some(value) = current {
        // the last band ends at the end of the trace, not at the right edge of
        // an empty surface
        let end_x = trace_end_x(frame, width);
        if end_x > segment_start {
            let tone = value_tone::of(value);
            bands.add(band, segment_start, end_x, segment_start <= 0.0, true, tone);
            stats.bands += 1;
            if labels {
                label_segment(
                    context,
                    value,
                    tone,
                    &setting,
                    format_width,
                    segment_start,
                    end_x,
                    band.upper,
                    band.lower,
                    stats,
                );
            }
        }
    }
    bands.finish();
}

/// Accumulates bus-band outlines into one path per value tone.
///
/// A run of known segments stays one `stroke()` with the row/series colour,
/// exactly like the renderer used to draw every band in one path. Only an
/// X-like or high-Z run opens another path, so dense known buses pay nothing
/// for the semantic colours.
struct BandStroke<'a> {
    context: &'a CanvasRenderingContext2d,
    color: &'a str,
    line_width: f64,
    tone: Option<ValueTone>,
    open: bool,
}

impl<'a> BandStroke<'a> {
    fn new(context: &'a CanvasRenderingContext2d, color: &'a str, line_width: f64) -> Self {
        Self {
            context,
            color,
            line_width,
            tone: None,
            open: false,
        }
    }

    fn add(
        &mut self,
        band: &Band,
        from: f64,
        to: f64,
        open_start: bool,
        open_end: bool,
        tone: ValueTone,
    ) {
        if self.tone != Some(tone) {
            if self.open {
                self.context.stroke();
            }
            self.context
                .set_stroke_style_str(tone_color(tone, self.color));
            self.context.begin_path();
            self.tone = Some(tone);
            self.open = true;
        }
        band.trace(
            self.context,
            from,
            to,
            open_start,
            open_end,
            self.line_width,
        );
    }

    fn finish(&mut self) {
        if self.open {
            self.context.stroke();
            self.open = false;
        }
    }
}

/// The vertical geometry of one bus row. The wave convention draws a multi bit
/// value as a band: two horizontal edges joined by diagonals, with consecutive
/// values meeting in a point on the middle line.
struct Band {
    upper: f64,
    lower: f64,
    mid: f64,
}

impl Band {
    /// The band of a base row: the row's padded box.
    fn row(top: f64) -> Self {
        Self {
            upper: top + ROW_PAD,
            lower: top + ROW_HEIGHT - ROW_PAD,
            mid: top + ROW_HEIGHT / 2.0,
        }
    }

    /// The band of the `inset`-th extra series: the same box, shrunk by
    /// `inset` pixels on both edges so several bands stay visible inside one
    /// row. A row too short for the inset keeps a one-pixel band instead of
    /// flipping inside out.
    fn inset(top: f64, inset: f64) -> Self {
        let base = Self::row(top);
        let limit = (base.lower - base.upper) / 2.0 - 1.0;
        let inset = inset.clamp(0.0, limit.max(0.0));
        Self {
            upper: base.upper + inset,
            lower: base.lower - inset,
            mid: base.mid,
        }
    }

    /// Add one value's outline to the current path.
    ///
    /// A normal segment is a hexagon (`>` like ends). A segment too short for
    /// two diagonals degrades to a diamond so neighbouring values still join
    /// without a vertical edge.
    ///
    /// `open_start` / `open_end` mean the segment is cut off by the view edge:
    /// the transition happened outside the window, so that end is a plain
    /// vertical edge instead of a diagonal. Every other viewer does this; a
    /// hexagon at the border would claim a transition nobody can see.
    ///
    /// `line_width` caps the diagonal so a thin series band keeps its joins.
    fn trace(
        &self,
        context: &CanvasRenderingContext2d,
        from: f64,
        to: f64,
        open_start: bool,
        open_end: bool,
        line_width: f64,
    ) {
        let length = to - from;
        // `NaN` (an unset cursor) and an empty range draw nothing
        if length.is_nan() || length <= 0.0 {
            return;
        }
        let full_slant = BUS_SLANT.min(length / 2.0).max(line_width);
        let start_slant = if open_start { 0.0 } else { full_slant };
        let end_slant = if open_end { 0.0 } else { full_slant };
        context.move_to(from, self.mid);
        context.line_to(from + start_slant, self.upper);
        if length > start_slant + end_slant {
            context.line_to(to - end_slant, self.upper);
        }
        context.line_to(to, self.mid);
        context.line_to(to - end_slant, self.lower);
        if length > start_slant + end_slant {
            context.line_to(from + start_slant, self.lower);
        }
        context.line_to(from, self.mid);
    }
}

/// One row in analog mode: a sampled line through the numeric values.
///
/// The samples are the value changes on screen, decimated to one per pixel like
/// the digital renderers. Between two changes the value is **held**, exactly
/// like a digital row: a horizontal segment and then a vertical jump at the
/// change. Interpolating the samples looked nicer on a data sheet but lied
/// about the waveform — there is no value between 3 and 7, so the trace must
/// not draw a line through 5. `x`/`z`/unknown samples break the line: the trace
/// holds the last known value up to the gap and resumes at the next sample.
fn draw_analog_row(
    context: &CanvasRenderingContext2d,
    frame: &Frame<'_>,
    item: &SignalItem,
    top: f64,
    width: f64,
    dpr: f64,
    stats: &mut PaintStats,
) {
    // The vertical scale is the range of the *visible* samples of every trace of
    // this row, so an analog row uses its whole height and the base and its
    // comparison series share one scale (without that, two traces of the same
    // signal would be drawn to different scales and the overlay would lie).
    let scale = analog_scale(
        std::iter::once(&item.values).chain(item.drawn_series().map(|series| &series.values)),
        &item.setting,
    );
    let Some(scale) = scale else {
        // nothing numeric on screen (an event row, a string, only x/z): keep
        // the row's place with the muted "no data" line
        draw_no_data(context, top, width);
        return;
    };

    draw_analog_trace(
        context,
        frame,
        &item.values,
        &color_string(&item.setting),
        &item.setting,
        scale,
        top,
        width,
        dpr,
        stats,
    );
    stats.analog += 1;
}

/// The vertical range of the samples of `values` that share one analog scale,
/// or `None` when none of them is numeric.
///
/// The scale is taken from the *whole fetched window* (the visible range plus
/// its margin), not only from the visible slice: a pan inside the margin then
/// keeps the same scale, and the base and its comparison series are plotted on
/// the identical scale, which is what makes the overlay comparable.
fn analog_scale<'a>(
    values: impl IntoIterator<Item = &'a RowValues>,
    setting: &Settings,
) -> Option<(f64, f64)> {
    let mut min = f64::INFINITY;
    let mut max = f64::NEG_INFINITY;
    let mut found = false;
    for values in values {
        let mut sample = |value: &WaveValue| {
            if let Some(number) = analog_number(value, setting) {
                found = true;
                min = min.min(number);
                max = max.max(number);
            }
        };
        if let Some(window) = values.cached() {
            // the value carried in from before the window and every change of it
            if let Some(before) = window.first_value() {
                sample(before);
            }
            for (_, value) in window.changes() {
                sample(value);
            }
        }
    }
    (found && min.is_finite() && max.is_finite()).then_some((min, max))
}

/// One analog trace on a scale shared with the row's other traces.
#[allow(clippy::too_many_arguments)]
fn draw_analog_trace(
    context: &CanvasRenderingContext2d,
    frame: &Frame<'_>,
    values: &RowValues,
    color: &str,
    setting: &Settings,
    scale: (f64, f64),
    top: f64,
    width: f64,
    dpr: f64,
    stats: &mut PaintStats,
) {
    let (start, end) = frame.view.window(width);
    let upper = top + ROW_PAD;
    let lower = top + ROW_HEIGHT - ROW_PAD;
    let (min, max) = scale;
    let spread = max - min;
    let y_of = |number: f64| -> f64 {
        if spread > 0.0 {
            lower - (number - min) / spread * (lower - upper)
        } else {
            (upper + lower) / 2.0
        }
    };

    context.set_stroke_style_str(color);
    context.set_line_width(WAVE_LINE);
    context.set_line_join("round");
    context.begin_path();

    // y of the last known sample; `None` while the trace is inside a gap
    let mut last: Option<f64> = None;
    // seed the left edge with the value in effect at the window start, so the
    // trace is not empty until the first in-window change
    if let Some(value) = values.value_at(start) {
        let point = analog_number(value, setting).map(&y_of);
        analog_point(context, &mut last, 0.0, point);
    }
    values.for_each_change(start, end, &frame.view, width, |x, value| {
        stats.changes += 1;
        // same crisp column as the cursor lines (see `geometry::crisp`)
        let x = crisp(x, dpr);
        let point = analog_number(value, setting).map(&y_of);
        analog_point(context, &mut last, x, point);
    });
    if let Some(previous) = last {
        // hold the last value up to the end of the trace (never past it)
        context.line_to(trace_end_x(frame, width), previous);
    }
    context.stroke();
}

/// Add one analog sample (or a gap) to the current path.
///
/// A sample is a step: the trace stays on the previous level until the change
/// position, then jumps vertically to the new one.
fn analog_point(
    context: &CanvasRenderingContext2d,
    last: &mut Option<f64>,
    x: f64,
    point: Option<f64>,
) {
    match point {
        Some(y) => {
            match *last {
                Some(previous) => {
                    context.line_to(x, previous);
                    context.line_to(x, y);
                }
                None => context.move_to(x, y),
            }
            *last = Some(y);
        }
        None => {
            // the value became unknown: hold up to the gap and break the line
            if let Some(previous) = *last {
                context.line_to(x, previous);
            }
            *last = None;
        }
    }
}

/// Numeric value of one sample for analog drawing.
///
/// `None` when the value has no number: any `x`/`z` bit, a string, an event, a
/// NaN real, or a vector wider than what the formatter can represent.
fn analog_number(value: &WaveValue, setting: &Settings) -> Option<f64> {
    match value {
        WaveValue::Real(number) => number.is_finite().then_some(*number),
        other => {
            let bits = other.as_bits()?;
            let raw = bits.as_u64()?;
            let width = bits.width();
            if setting.show_type == ShowType::SInt && (1..=63).contains(&width) {
                // two's complement, so a signed bus is plotted around zero
                let modulus = 1i64 << width;
                let signed = if raw & (1u64 << (width - 1)) != 0 {
                    raw as i64 - modulus
                } else {
                    raw as i64
                };
                return Some(signed as f64);
            }
            Some(raw as f64)
        }
    }
}

/// The label of one value: bit vectors follow the row's `ShowType` (or its
/// fixed-point scale), reals and strings are printed as they are, events have no
/// text.
///
/// Delegates to [`crate::nav::value_text_bare`]: the wave view is a picture of
/// the data, so it shows the bare digits (`37`, not `'h25`) in both the band
/// labels and the cursor value column. The data views (editor inlay hints,
/// export, find) keep the prefixed form; sharing the rest of the formatter
/// means the two can never disagree about radix, signedness or fixed point.
pub(crate) fn value_text(value: &WaveValue, width: usize, setting: &Settings) -> Option<String> {
    crate::nav::value_text_bare(
        value,
        width,
        &crate::nav::ValueFormat::from_setting(setting),
    )
}

/// The glyph that marks a band label cut short by a narrow segment.
const ELLIPSIS: &str = "…";

/// How a band label is fitted into the segment that holds it.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum LabelFit {
    /// The whole text fits with the 6 px air kept on both sides.
    Full,
    /// Keep the first `n` characters and append [`ELLIPSIS`]; `n` may be 0.
    Truncated(usize),
    /// Not even the ellipsis fits: draw nothing.
    Hidden,
}

/// Decide how a label fits into `max_width` css pixels.
///
/// `full_width` is the whole text's advance width as the canvas measured it;
/// `char_widths` the advance width of every character (only read when the text
/// does not fit); `ellipsis_width` the measured width of [`ELLIPSIS`].
/// Pure on purpose: the host tests can cover every boundary without a DOM, and
/// the canvas layer only supplies the measurements.
pub(crate) fn fit_label(
    full_width: f64,
    char_widths: &[f64],
    ellipsis_width: f64,
    max_width: f64,
) -> LabelFit {
    if !full_width.is_finite() || !max_width.is_finite() || max_width <= 0.0 {
        return LabelFit::Hidden;
    }
    if full_width <= max_width {
        return LabelFit::Full;
    }
    if !ellipsis_width.is_finite() || ellipsis_width <= 0.0 || ellipsis_width > max_width {
        return LabelFit::Hidden;
    }
    let mut width = 0.0;
    let mut kept = 0usize;
    for &char_width in char_widths {
        if !char_width.is_finite() || width + char_width + ellipsis_width > max_width {
            break;
        }
        width += char_width;
        kept += 1;
    }
    LabelFit::Truncated(kept)
}

/// Advance width of every character of `text`, measured with the current font.
///
/// Only the prefix that could still fit is measured: the first character that
/// overflows stops the walk, so a long ASCII value costs a few measurements,
/// not one per byte.
fn measured_char_widths(
    context: &CanvasRenderingContext2d,
    text: &str,
    max_width: f64,
    ellipsis_width: f64,
) -> Vec<f64> {
    let mut widths = Vec::new();
    let mut total = 0.0;
    let mut buffer = [0u8; 4];
    for character in text.chars() {
        let Ok(metrics) = context.measure_text(character.encode_utf8(&mut buffer)) else {
            break;
        };
        let width = metrics.width();
        total += width;
        widths.push(width);
        if total + ellipsis_width > max_width {
            break;
        }
    }
    widths
}

/// Draw the value of one bus segment in the middle of its band, if the text fits
/// between `from` and `to`.
///
/// A value that does not fit is truncated to the longest prefix that fits with a
/// single [`ELLIPSIS`], never dropped for being slightly too wide: the waveform
/// used to lose the label entirely when the segment was a few pixels too narrow,
/// which read as "this band has no value". Only when even the ellipsis cannot fit
/// is nothing drawn.
//the arguments are the drawing frame, the band, the label text and its geometry;
//a struct for a single private helper would not make it clearer
#[allow(clippy::too_many_arguments)]
fn label_segment(
    context: &CanvasRenderingContext2d,
    value: &WaveValue,
    tone: ValueTone,
    setting: &Settings,
    format_width: usize,
    from: f64,
    to: f64,
    upper: f64,
    lower: f64,
    stats: &mut PaintStats,
) {
    let Some(text) = value_text(value, format_width, setting) else {
        return;
    };
    let segment = to - from;
    if !segment.is_finite() || segment <= 0.0 {
        return;
    }
    context.set_font(FONT);
    let Ok(metrics) = context.measure_text(&text) else {
        return;
    };
    // keep a little air on both sides, and never draw over the next transition
    let max_width = segment - 6.0;
    let full_width = metrics.width();
    let ellipsis_width = context
        .measure_text(ELLIPSIS)
        .map(|metrics| metrics.width())
        .unwrap_or(0.0);
    let fit = if full_width <= max_width {
        LabelFit::Full
    } else if !ellipsis_width.is_finite() || ellipsis_width <= 0.0 || ellipsis_width > max_width {
        LabelFit::Hidden
    } else {
        // only now pay for the per-character measurements
        let widths = measured_char_widths(context, &text, max_width, ellipsis_width);
        fit_label(full_width, &widths, ellipsis_width, max_width)
    };
    let drawn = match fit {
        LabelFit::Hidden => {
            // even the ellipsis does not fit: the segment keeps its band only
            stats.labels_hidden += 1;
            return;
        }
        LabelFit::Full => text,
        LabelFit::Truncated(kept) => {
            stats.labels_truncated += 1;
            let mut truncated: String = text.chars().take(kept).collect();
            truncated.push_str(ELLIPSIS);
            truncated
        }
    };
    let Ok(drawn_metrics) = context.measure_text(&drawn) else {
        return;
    };
    stats.labels += 1;
    record_label(&drawn);
    // Known labels stay the neutral text colour; X/Z labels carry the same
    // semantic colour as their band.
    context.set_fill_style_str(tone_color(tone, palette::TEXT));
    let y = (upper + lower) / 2.0;
    context.set_text_baseline("middle");
    //centred in the band, like every waveform viewer draws a bus value
    let _ = context.fill_text(&drawn, from + (segment - drawn_metrics.width()) / 2.0, y);
}

/// How many band labels the QA seam keeps from one frame.
///
/// A dense bus dump can draw thousands of labels; the seam is for assertions,
/// not for a full export, so it keeps the first few hundred.
const DEBUG_LABEL_CAP: usize = 256;

thread_local! {
    /// The band labels the last [`paint`] drew, in drawing order, for the QA
    /// seam (`window.__waveDebug.labels`). Cleared and refilled every frame.
    static LAST_LABELS: std::cell::RefCell<Vec<String>> =
        const { std::cell::RefCell::new(Vec::new()) };
}

/// Remember one drawn label for the QA seam.
fn record_label(text: &str) {
    LAST_LABELS.with(|labels| {
        let mut labels = labels.borrow_mut();
        if labels.len() < DEBUG_LABEL_CAP {
            labels.push(text.to_string());
        }
    });
}

fn draw_band(context: &CanvasRenderingContext2d, from: f64, to: f64, width: f64, height: f64) {
    let left = from.min(to).max(0.0);
    let right = from.max(to).min(width);
    if right <= left {
        return;
    }
    context.set_fill_style_str(palette::DRAG);
    context.fill_rect(left, 0.0, right - left, height);
}

fn draw_cursors(
    context: &CanvasRenderingContext2d,
    frame: &Frame<'_>,
    dpr: f64,
    width: f64,
    height: f64,
) {
    context.set_line_width(1.0);
    for (cursor, color) in [
        (frame.cursor1, palette::CURSOR_A),
        (frame.cursor2, palette::CURSOR_B),
    ] {
        let Some(cursor) = cursor else {
            continue;
        };
        let x = crisp(frame.view.x_of(cursor.max(0) as Time), dpr);
        if x < -1.0 || x > width + 1.0 {
            continue;
        }
        context.set_stroke_style_str(color);
        context.begin_path();
        context.move_to(x, 0.0);
        context.line_to(x, height);
        context.stroke();
    }
}

/// The stroke/fill colour for a value tone: X-like states are red, high-Z
/// states yellow, and fully known values keep the row/series colour (or the
/// neutral label colour passed as `base`).
fn tone_color(tone: ValueTone, base: &str) -> &str {
    match tone {
        ValueTone::Known => base,
        ValueTone::Unknown => palette::STATE_X,
        ValueTone::HighZ => palette::STATE_Z,
    }
}

/// `rgb(r,g,b)` for a row's colour.
fn color_string(setting: &Settings) -> String {
    color_string_of(setting.color)
}

/// `rgb(r,g,b)` for any colour (a row's own, or a comparison slot's).
fn color_string_of(color: (u8, u8, u8)) -> String {
    format!("rgb({},{},{})", color.0, color.1, color.2)
}

/// Numbers from one redraw, for the QA harness and for profiling.
#[derive(Clone, Copy, Debug, Default)]
pub struct DebugInfo {
    /// Wall time of the whole redraw (decode + paint), in milliseconds.
    pub redraw_ms: f64,
    /// Wall time spent decoding newly visible rows, in milliseconds.
    pub decode_ms: f64,
    /// Rows drawn / changes visited by the paint pass.
    pub stats: PaintStats,
    /// Rows in the viewport.
    pub visible: usize,
    /// Rows decoded by this redraw (0 means every visible row was cached).
    pub decoded: usize,
    /// Bytes the backend holds in its decode cache.
    pub decoded_bytes: usize,
    /// Rows in the model.
    pub total_rows: usize,
    /// Scroll offset of the row list.
    pub scroll_top: f64,
    /// Index of the first drawn row.
    pub first_row: usize,
    /// First cursor, in wave time.
    pub cursor1: Option<i32>,
    /// Second cursor, in wave time.
    pub cursor2: Option<i32>,
    /// Zoom/pan state, so a test can see that a gesture changed the view.
    pub view: View,
    /// Last time stamp of the dump, when the format reports one. Rows stop
    /// drawing there and the view cannot be panned past it.
    pub trace_end: Option<i64>,
    /// Memory readout: wasm linear memory, the open dumps' file bytes, the
    /// decoded cache and its budget (Wave 12).
    pub memory: super::memory::MemoryStats,
}

/// Expose one redraw's numbers on `window.__waveDebug` for the QA harness.
pub fn publish_debug(info: &DebugInfo) {
    let Some(window) = web_sys::window() else {
        return;
    };
    let object = js_sys::Object::new();
    let set = |key: &str, value: JsValue| {
        let _ = js_sys::Reflect::set(&object, &JsValue::from_str(key), &value);
    };
    set("rows", JsValue::from_f64(info.stats.rows as f64));
    set("changes", JsValue::from_f64(info.stats.changes as f64));
    set("bands", JsValue::from_f64(info.stats.bands as f64));
    set("analog", JsValue::from_f64(info.stats.analog as f64));
    // Wave 21: the extra comparison traces the last paint drew. Additive key:
    // the existing assertions read the fields above unchanged.
    set("series", JsValue::from_f64(info.stats.series as f64));
    set("visible", JsValue::from_f64(info.visible as f64));
    set("decoded", JsValue::from_f64(info.decoded as f64));
    set(
        "decoded_bytes",
        JsValue::from_f64(info.decoded_bytes as f64),
    );
    set("redraw_ms", JsValue::from_f64(info.redraw_ms));
    set("decode_ms", JsValue::from_f64(info.decode_ms));
    set("total_rows", JsValue::from_f64(info.total_rows as f64));
    set("scroll_top", JsValue::from_f64(info.scroll_top));
    set("first_row", JsValue::from_f64(info.first_row as f64));
    set("x_axis", JsValue::from_f64(info.view.x_axis));
    set("size", JsValue::from_f64(info.view.size));
    set(
        "trace_end",
        info.trace_end
            .map_or(JsValue::NULL, |end| JsValue::from_f64(end as f64)),
    );
    set(
        "cursor1",
        info.cursor1
            .map_or(JsValue::NULL, |cursor| JsValue::from_f64(cursor as f64)),
    );
    set(
        "cursor2",
        info.cursor2
            .map_or(JsValue::NULL, |cursor| JsValue::from_f64(cursor as f64)),
    );
    // Wave 12: the memory readout, as one nested object so a consumer reads
    // `__waveDebug.memory.wasmBytes` and friends. Kept together because a
    // memory assertion wants the four numbers as one snapshot.
    let memory = js_sys::Object::new();
    let set_memory = |key: &str, value: f64| {
        let _ = js_sys::Reflect::set(&memory, &JsValue::from_str(key), &JsValue::from_f64(value));
    };
    set_memory("wasmBytes", info.memory.wasm_bytes as f64);
    set_memory("fileBytes", info.memory.file_bytes as f64);
    set_memory("decodedBytes", info.memory.decoded_bytes as f64);
    set_memory("budget", info.memory.budget as f64);
    set_memory("dumps", info.memory.dumps as f64);
    set_memory("unloaded", info.memory.unloaded as f64);
    set_memory("released", info.memory.released as f64);
    // Wave 17: the library's own accounting, so a QA run can see whether the
    // backend materialised a random-access body (the multi-GB peak). These keys
    // are additive; the existing assertions keep reading the fields above.
    set_memory(
        "sourceRetainedBytes",
        info.memory.lib.source_retained_bytes as f64,
    );
    set_memory(
        "sourceMappedBytes",
        info.memory.lib.source_mapped_bytes as f64,
    );
    set_memory("hierarchyBytes", info.memory.lib.hierarchy_bytes as f64);
    set_memory("packedBytes", info.memory.lib.packed_bytes as f64);
    set_memory(
        "decodedStructBytes",
        info.memory.lib.decoded_struct_bytes as f64,
    );
    set_memory(
        "decodedPayloadBytes",
        info.memory.lib.decoded_payload_bytes as f64,
    );
    set_memory("timeTableBytes", info.memory.lib.time_table_bytes as f64);
    set_memory("cacheBytes", info.memory.lib.cache_bytes as f64);
    set_memory("libTotalBytes", info.memory.lib.total_bytes as f64);
    set_memory(
        "lookupCacheEntries",
        info.memory.lib.lookup_cache_entries as f64,
    );
    set_memory(
        "lookupCacheBytes",
        info.memory.lib.lookup_cache_bytes as f64,
    );
    let _ = js_sys::Reflect::set(
        &memory,
        &JsValue::from_str("bodyMaterialised"),
        &JsValue::from_bool(info.memory.lib.body_materialised()),
    );
    let _ = js_sys::Reflect::set(
        &memory,
        &JsValue::from_str("overBudget"),
        &JsValue::from_bool(info.memory.over_budget()),
    );
    // native mode: the backend's dump_memory_stats snapshot (refresh in the
    // wave pane); absent in the browser build and before the first answer
    #[cfg(any(feature = "tauri", feature = "web-remote"))]
    if let Some(snapshot) = crate::remote::native_memory() {
        let native_object = js_sys::Object::new();
        let set_native = |key: &str, value: f64| {
            let _ = js_sys::Reflect::set(
                &native_object,
                &JsValue::from_str(key),
                &JsValue::from_f64(value),
            );
        };
        if let Some(process) = &snapshot.process {
            if let Some(current) = process.current_bytes {
                set_native("processCurrentBytes", current as f64);
            }
            if let Some(peak) = process.peak_bytes {
                set_native("processPeakBytes", peak as f64);
            }
        }
        if let Some(native) = &snapshot.dump {
            set_native("retainedBytes", native.retained_bytes as f64);
            set_native("mappedBytes", native.mapped_bytes as f64);
            set_native("sourceRetainedBytes", native.source_retained_bytes as f64);
            set_native("sourceMappedBytes", native.source_mapped_bytes as f64);
            set_native("hierarchyBytes", native.hierarchy_bytes as f64);
            set_native("packedBytes", native.packed_bytes as f64);
            set_native("decodedStructBytes", native.decoded_struct_bytes as f64);
            set_native("decodedPayloadBytes", native.decoded_payload_bytes as f64);
            set_native("timeTableBytes", native.time_table_bytes as f64);
            set_native("lookupCacheEntries", native.lookup_cache_entries as f64);
            set_native("lookupCacheBytes", native.lookup_cache_bytes as f64);
            set_native("cacheBytes", native.cache_bytes as f64);
            set_native("totalBytes", native.total_bytes as f64);
            let _ = js_sys::Reflect::set(
                &native_object,
                &JsValue::from_str("bodyMaterialised"),
                &JsValue::from_bool(native.time_table_bytes > 0 || native.packed_bytes > 0),
            );
        }
        let _ = js_sys::Reflect::set(&memory, &JsValue::from_str("native"), &native_object);
    }
    set("memory", memory.into());
    // Wave 18: the band value labels the last paint actually drew, in drawing
    // order, plus how many were ellipsized or dropped. Additive keys: the QA
    // harness can assert the displayed digits without reading pixels, and the
    // existing fields above are untouched. `labels` is capped at
    // `DEBUG_LABEL_CAP` entries; `labels_drawn` is the true count.
    let labels = js_sys::Array::new();
    LAST_LABELS.with(|stored| {
        for text in stored.borrow().iter() {
            labels.push(&JsValue::from_str(text));
        }
    });
    set("labels", labels.into());
    set("labels_drawn", JsValue::from_f64(info.stats.labels as f64));
    set(
        "labels_truncated",
        JsValue::from_f64(info.stats.labels_truncated as f64),
    );
    set(
        "labels_hidden",
        JsValue::from_f64(info.stats.labels_hidden as f64),
    );
    // R2: the shell's re-render counter, written by `App::rendered` into
    // `__waveRenderCount`. Carried over here because this function replaces the
    // whole debug object on every redraw; it is *not* a per-component counter.
    if let Ok(count) = js_sys::Reflect::get(&window, &JsValue::from_str("__waveRenderCount")) {
        if count.as_f64().is_some() {
            set("render_count", count);
        }
    }
    // the wave pane's own re-render count (same carry-over for the same reason)
    if let Ok(count) = js_sys::Reflect::get(&window, &JsValue::from_str("__wavePaneRenderCount")) {
        if count.as_f64().is_some() {
            set("pane_render_count", count);
        }
    }
    set("at", JsValue::from_f64(js_sys::Date::now()));
    let _ = js_sys::Reflect::set(&window, &JsValue::from_str("__waveDebug"), &object);
}

#[cfg(test)]
mod tests {
    use super::{fit_label, LabelFit};

    /// A monospace measurement: every character is `width` css px wide.
    fn char_widths(chars: usize, width: f64) -> Vec<f64> {
        vec![width; chars]
    }

    #[test]
    fn a_label_that_fits_is_drawn_in_full() {
        assert_eq!(fit_label(42.0, &[], 6.3, 60.0), LabelFit::Full);
        // exactly at the limit still fits: no ellipsis is added for no reason
        assert_eq!(fit_label(60.0, &[], 6.3, 60.0), LabelFit::Full);
        // a fractional measurement just inside the limit fits too
        assert_eq!(fit_label(59.9, &[], 6.3, 60.0), LabelFit::Full);
    }

    #[test]
    fn a_label_that_does_not_fit_keeps_the_longest_prefix_plus_the_ellipsis() {
        // 6.3 px per character + a 6.3 px ellipsis; 30 px is room for 3 chars
        assert_eq!(
            fit_label(63.0, &char_widths(10, 6.3), 6.3, 30.0),
            LabelFit::Truncated(3)
        );
        // 31.6 px is enough for a 4th character (31.5 is the exact prefix)
        assert_eq!(
            fit_label(63.0, &char_widths(10, 6.3), 6.3, 31.6),
            LabelFit::Truncated(4)
        );
        // the ellipsis alone fits: a single "…" still beats an empty band
        assert_eq!(
            fit_label(63.0, &char_widths(10, 6.3), 6.3, 6.4),
            LabelFit::Truncated(0)
        );
        // a proportional fallback font is measured per character, not assumed
        let proportional = [3.0, 12.0, 3.0, 3.0, 3.0];
        assert_eq!(
            fit_label(30.0, &proportional, 6.0, 24.0),
            LabelFit::Truncated(3)
        );
        assert_eq!(
            fit_label(30.0, &proportional, 6.0, 27.0),
            LabelFit::Truncated(4)
        );
    }

    #[test]
    fn a_label_is_hidden_only_when_even_the_ellipsis_does_not_fit() {
        assert_eq!(
            fit_label(63.0, &char_widths(10, 6.3), 6.3, 6.2),
            LabelFit::Hidden
        );
        assert_eq!(
            fit_label(63.0, &char_widths(10, 6.3), 6.3, 0.0),
            LabelFit::Hidden
        );
        assert_eq!(
            fit_label(63.0, &char_widths(10, 6.3), 6.3, -4.0),
            LabelFit::Hidden
        );
        // a broken measurement never draws a garbage label
        assert_eq!(
            fit_label(f64::NAN, &char_widths(3, 6.3), 6.3, 30.0),
            LabelFit::Hidden
        );
        assert_eq!(
            fit_label(63.0, &char_widths(10, 6.3), f64::NAN, 30.0),
            LabelFit::Hidden
        );
        // ... and a broken character width ends the prefix there
        let broken = [6.3, f64::NAN, 6.3];
        assert_eq!(fit_label(63.0, &broken, 6.3, 30.0), LabelFit::Truncated(1));
    }

    #[test]
    fn the_canvas_label_drops_the_radix_prefix() {
        use super::value_text;
        use wave_insight_lib::waveform::{BitValue, Bits, ShowType, WaveValue};
        let mut setting = crate::state::Settings::new();
        setting.show_type = ShowType::Hex;
        let value = WaveValue::Bits(Bits::new_msb_first(
            (0..8)
                .rev()
                .map(|bit| {
                    if 0x2au64 & (1 << bit) != 0 {
                        BitValue::One
                    } else {
                        BitValue::Zero
                    }
                })
                .collect(),
        ));
        // the wave view (band labels + cursor value column) shows bare digits
        assert_eq!(value_text(&value, 8, &setting).as_deref(), Some("2a"));
        // the data form keeps the prefix: inlay hints / export / find are not
        // affected by the wave view's presentation
        assert_eq!(
            crate::nav::value_text(&value, 8, &crate::nav::ValueFormat::base(ShowType::Hex))
                .as_deref(),
            Some("'h2a")
        );
    }
}
