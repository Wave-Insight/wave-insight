//! The semantic colour class of one displayed value.
//!
//! Digital waveform viewers give unknown and high-impedance states their own
//! colours instead of the signal's normal trace colour: X-like bits are red
//! and Z (floating) bits are yellow. A value that mixes X and Z is treated as
//! unknown (red); the two warnings are never averaged into a third colour.
//! The same classification drives the canvas (1-bit traces, bus bands and
//! labels) and the cursor value columns, so the two representations cannot
//! disagree.

use wave_insight_lib::waveform::{BitValue, WaveValue};

/// How a value should be coloured, independently of the signal's own colour.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum ValueTone {
    /// Fully defined (or a real/string/event value): use the signal's colour.
    #[default]
    Known,
    /// At least one X-like bit (`x`, `u`, `w`, `-`): red.
    Unknown,
    /// At least one Z bit and no X-like bit: yellow.
    HighZ,
}

impl ValueTone {
    /// The css class suffix for a cursor value column; empty for a known value.
    pub fn class_suffix(self) -> &'static str {
        match self {
            ValueTone::Known => "",
            ValueTone::Unknown => " tone-x",
            ValueTone::HighZ => " tone-z",
        }
    }
}

/// Classify a value by its unknown/high-impedance bits.
///
/// Real, string and event values have no bit state and stay known. A wide
/// vector is scanned once; the first X-like bit decides immediately, while the
/// Z flag only matters when no X appears.
pub fn of(value: &WaveValue) -> ValueTone {
    let Some(bits) = value.as_bits() else {
        return ValueTone::Known;
    };
    let mut high_z = false;
    for bit in bits.iter_msb_to_lsb() {
        match bit {
            BitValue::X | BitValue::U | BitValue::W | BitValue::Dash => {
                return ValueTone::Unknown;
            }
            BitValue::Z => high_z = true,
            BitValue::Zero | BitValue::One | BitValue::H | BitValue::L => {}
        }
    }
    if high_z {
        ValueTone::HighZ
    } else {
        ValueTone::Known
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use wave_insight_lib::waveform::Bits;

    fn bits(bits: &[BitValue]) -> WaveValue {
        WaveValue::Bits(Bits::new_msb_first(bits.to_vec()))
    }

    #[test]
    fn known_and_weak_known_bits_have_no_tone() {
        assert_eq!(
            of(&bits(&[
                BitValue::Zero,
                BitValue::One,
                BitValue::H,
                BitValue::L
            ])),
            ValueTone::Known
        );
        assert_eq!(of(&WaveValue::Real(1.5)), ValueTone::Known);
        assert_eq!(of(&WaveValue::String("xz".into())), ValueTone::Known);
    }

    #[test]
    fn x_like_bits_are_red() {
        for bit in [BitValue::X, BitValue::U, BitValue::W, BitValue::Dash] {
            assert_eq!(
                of(&bits(&[BitValue::One, bit, BitValue::Zero])),
                ValueTone::Unknown
            );
        }
    }

    #[test]
    fn high_impedance_is_yellow_and_x_wins_a_mixed_value() {
        assert_eq!(
            of(&bits(&[BitValue::One, BitValue::Z, BitValue::Zero])),
            ValueTone::HighZ
        );
        assert_eq!(
            of(&bits(&[
                BitValue::One,
                BitValue::Z,
                BitValue::Zero,
                BitValue::X
            ])),
            ValueTone::Unknown
        );
    }

    #[test]
    fn value_column_classes_keep_the_cursor_class_first() {
        assert_eq!(ValueTone::Known.class_suffix(), "");
        assert_eq!(ValueTone::Unknown.class_suffix(), " tone-x");
        assert_eq!(ValueTone::HighZ.class_suffix(), " tone-z");
    }
}
