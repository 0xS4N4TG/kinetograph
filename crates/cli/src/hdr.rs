//! Places the renderer's picture in an HDR signal: Rec.2020 primaries, a PQ or HLG transfer curve, 10-bit Y'CbCr.
//!
//! The renderer's frames stay what they are: RGBA8, sRGB-encoded, straight alpha. Nothing here invents light the
//! picture does not have. The picture's white (sRGB 255) is put at `Hdr::white` nits and everything else below it, so
//! the file is the SDR picture inside an HDR container, shown at a known brightness with BT.709 colours kept as they are.
//!
//! Each pixel goes through these steps:
//!
//! 1. sRGB decode to linear BT.709 light, 0 to 1 (IEC 61966-2-1).
//! 2. BT.709 primaries to BT.2020 primaries (the matrix of ITU-R BT.2087).
//! 3. The transfer curve. PQ: the display light is `linear * white` nits, and the signal is the inverse EOTF of
//!    SMPTE ST 2084. HLG: the display light of a nominal 1000-nit display is `linear * white / 1000`, the scene light
//!    is the inverse OOTF of ITU-R BT.2100 (system gamma 1.2) of that, and the signal is the BT.2100 HLG OETF of the
//!    scene light. White at 203 nits comes to a signal of 0.58 in PQ and 0.75 in HLG, the reference levels of
//!    ITU-R BT.2408.
//! 4. R'G'B' to Y'CbCr with the BT.2020 non-constant-luminance coefficients, limited range.
//! 5. For 4:2:2 and 4:2:0, a chroma sample sits on the even pixel of its pair (chroma
//!    location "left"): across, that pixel counts twice and its two neighbours once; down, the two rows of a 4:2:0
//!    sample count the same.
//!
//! swscale is not used: it converts between matrices but applies no transfer curve.

use crate::encode::Pix;

/// The transfer curves `--hdr` names.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Curve {
    /// SMPTE ST 2084, the perceptual quantizer: the signal names absolute light, up to 10000 nits.
    Pq,
    /// Hybrid log-gamma (ARIB STD-B67, ITU-R BT.2100): the signal is relative to the display's peak.
    Hlg,
}

impl Curve {
    /// `pq` or `hlg`.
    pub fn parse(name: &str) -> Result<Curve, String> {
        match name.to_ascii_lowercase().as_str() {
            "pq" => Ok(Curve::Pq),
            "hlg" => Ok(Curve::Hlg),
            _ => Err(format!("unknown HDR curve {name:?}: use pq or hlg")),
        }
    }

    pub fn name(self) -> &'static str {
        match self {
            Curve::Pq => "pq",
            Curve::Hlg => "hlg",
        }
    }

    /// The name ffmpeg gives the transfer characteristic (`-color_trc`).
    pub fn ffmpeg_name(self) -> &'static str {
        match self {
            Curve::Pq => "smpte2084",
            Curve::Hlg => "arib-std-b67",
        }
    }

    /// The brightest white the curve can place, in nits: the top of the PQ signal, and the nominal peak of the
    /// display the HLG signal is made for.
    pub fn max_white(self) -> f64 {
        match self {
            Curve::Pq => PQ_PEAK,
            Curve::Hlg => HLG_PEAK,
        }
    }
}

/// How the picture is placed in the HDR signal.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Hdr {
    pub curve: Curve,
    /// The light of the picture's white (sRGB 255), in nits.
    pub white: f64,
}

impl Hdr {
    /// The placement `--hdr name` asks for, with `--hdr-white white` or the reference white. The white must be a level
    /// the curve can hold, and at least 1 nit.
    pub fn parse(name: &str, white: Option<f64>) -> Result<Hdr, String> {
        let curve = Curve::parse(name)?;
        let white = white.unwrap_or(REFERENCE_WHITE);
        if !(white.is_finite() && (1.0..=curve.max_white()).contains(&white)) {
            return Err(format!(
                "--hdr-white for {} must be between 1 and {} nits, got {white}",
                curve.name(),
                curve.max_white()
            ));
        }
        Ok(Hdr { curve, white })
    }
}

/// The white level when `--hdr-white` is not given: the HDR reference white of ITU-R BT.2408, in nits.
pub const REFERENCE_WHITE: f64 = 203.0;

/// The light the top of the PQ signal stands for, in nits (SMPTE ST 2084).
const PQ_PEAK: f64 = 10000.0;

/// The peak of the nominal display the HLG signal is made for, in nits (ITU-R BT.2100).
const HLG_PEAK: f64 = 1000.0;

/// The HLG system gamma of a 1000-nit display (ITU-R BT.2100).
const HLG_GAMMA: f64 = 1.2;

/// Linear BT.709 RGB to linear BT.2020 RGB, by rows (ITU-R BT.2087).
const BT709_TO_BT2020: [[f32; 3]; 3] = [
    [0.6274, 0.3293, 0.0433],
    [0.0691, 0.9195, 0.0114],
    [0.0164, 0.0880, 0.8956],
];

/// The luma coefficients of BT.2020 for red and blue; green takes the rest.
const KR: f32 = 0.2627;
const KB: f32 = 0.0593;

/// The sRGB decoding of an 8-bit level: linear light, 0 to 1 (IEC 61966-2-1).
fn srgb_to_linear(level: u8) -> f64 {
    let v = f64::from(level) / 255.0;
    if v <= 0.04045 {
        v / 12.92
    } else {
        ((v + 0.055) / 1.055).powf(2.4)
    }
}

/// The PQ signal, 0 to 1, for a display light of `nits` (the inverse EOTF of SMPTE ST 2084).
pub fn pq_signal(nits: f64) -> f64 {
    const M1: f64 = 2610.0 / 16384.0;
    const M2: f64 = 2523.0 / 4096.0 * 128.0;
    const C1: f64 = 3424.0 / 4096.0;
    const C2: f64 = 2413.0 / 4096.0 * 32.0;
    const C3: f64 = 2392.0 / 4096.0 * 32.0;
    let y = (nits / PQ_PEAK).clamp(0.0, 1.0).powf(M1);
    ((C1 + C2 * y) / (1.0 + C3 * y)).powf(M2)
}

/// The HLG signal for a scene light of `e`, 0 to 1 (the OETF of ITU-R BT.2100). Scene light above 1 has no signal of
/// its own and gives 1.
pub fn hlg_signal(e: f64) -> f64 {
    const A: f64 = 0.17883277;
    const B: f64 = 0.28466892;
    const C: f64 = 0.55991073;
    let e = e.max(0.0);
    if e <= 1.0 / 12.0 {
        (3.0 * e).sqrt()
    } else {
        (A * (12.0 * e - B).ln() + C).min(1.0)
    }
}

/// What the inverse HLG OOTF multiplies display light by, for a display luminance of `y` (both relative to the
/// 1000-nit peak): scene light is display light times `y^((1 - gamma) / gamma)`.
fn hlg_inverse_ootf_gain(y: f64) -> f64 {
    y.powf((1.0 - HLG_GAMMA) / HLG_GAMMA)
}

/// The signal a PQ file holds for a linear BT.2020 component (0 to 1 of the picture's white).
fn pq_of_linear(linear: f64, white: f64) -> f64 {
    pq_signal(linear * white)
}

/// The R'G'B' signal, each 0 to 1, of an 8-bit sRGB colour, worked out with the standards' formulas in `f64`. The
/// converter (`Tables`) uses lookup tables and `f32` instead; this is what it is checked against, and what it falls
/// back to for a value its tables do not cover.
pub fn signal(hdr: Hdr, rgb: [u8; 3]) -> [f64; 3] {
    let lin = rgb.map(srgb_to_linear);
    let wide = BT709_TO_BT2020.map(|row| {
        f64::from(row[0]) * lin[0] + f64::from(row[1]) * lin[1] + f64::from(row[2]) * lin[2]
    });
    match hdr.curve {
        Curve::Pq => wide.map(|c| pq_of_linear(c, hdr.white)),
        Curve::Hlg => {
            let display = wide.map(|c| c * hdr.white / HLG_PEAK);
            let y = f64::from(KR) * display[0]
                + f64::from(1.0 - KR - KB) * display[1]
                + f64::from(KB) * display[2];
            if y <= 0.0 {
                return [0.0; 3];
            }
            let gain = hlg_inverse_ootf_gain(y);
            display.map(|c| hlg_signal(c * gain))
        }
    }
}

/// Table points in each octave, as a power of two.
const STEPS_LOG2: u32 = 6;

/// The octaves a `LogTable` covers: from 2^-24, below any light an 8-bit level decodes to other than black, up to 2,
/// above any value the curves are asked for.
const LOWEST_EXPONENT: i32 = -24;
const HIGHEST_EXPONENT: i32 = 1;

/// A function of a positive `f32`, tabulated at points spaced evenly within each octave and read with linear
/// interpolation. The transfer curves are steep near black, where points spaced evenly over 0 to 1 would be too
/// coarse; spaced by octave, the table follows them to well under half a 10-bit code with 1601 points.
struct LogTable {
    values: Vec<f32>,
}

impl LogTable {
    /// The bits of the first point: its exponent field and the top `STEPS_LOG2` bits of the mantissa.
    const BASE: u32 = ((127 + LOWEST_EXPONENT) as u32) << STEPS_LOG2;
    /// The mantissa bits below a table point: the position between two points.
    const FRACTION_BITS: u32 = 23 - STEPS_LOG2;

    fn new(f: impl Fn(f64) -> f64) -> LogTable {
        let points = ((HIGHEST_EXPONENT - LOWEST_EXPONENT) as u32) << STEPS_LOG2;
        let values = (0..=points)
            .map(|i| {
                let x = f32::from_bits((Self::BASE + i) << Self::FRACTION_BITS);
                f(f64::from(x)) as f32
            })
            .collect();
        LogTable { values }
    }

    /// The function at `x`, or `None` when `x` is outside the octaves covered (zero included).
    #[inline]
    fn get(&self, x: f32) -> Option<f32> {
        let bits = x.to_bits();
        let at = (bits >> Self::FRACTION_BITS).wrapping_sub(Self::BASE) as usize;
        if at + 1 >= self.values.len() {
            return None;
        }
        let fraction = (bits & ((1 << Self::FRACTION_BITS) - 1)) as f32
            / (1_u32 << Self::FRACTION_BITS) as f32;
        let (low, high) = (self.values[at], self.values[at + 1]);
        Some(low + (high - low) * fraction)
    }
}

/// The lookup tables of one `Hdr`.
struct Tables {
    hdr: Hdr,
    /// `srgb_to_linear` of each 8-bit level.
    linear: [f32; 256],
    /// PQ: the signal of a linear BT.2020 component. HLG: the signal of a scene-light component.
    curve: LogTable,
    /// HLG only: the gain of the inverse OOTF for a display luminance.
    gain: Option<LogTable>,
}

impl Tables {
    fn new(hdr: Hdr) -> Tables {
        let mut linear = [0.0_f32; 256];
        for (level, value) in linear.iter_mut().enumerate() {
            *value = srgb_to_linear(level as u8) as f32;
        }
        let white = hdr.white;
        let (curve, gain) = match hdr.curve {
            Curve::Pq => (LogTable::new(move |c| pq_of_linear(c, white)), None),
            Curve::Hlg => (
                LogTable::new(hlg_signal),
                Some(LogTable::new(hlg_inverse_ootf_gain)),
            ),
        };
        Tables {
            hdr,
            linear,
            curve,
            gain,
        }
    }

    /// The R'G'B' signal of an 8-bit sRGB colour, each 0 to 1: `signal`, from the tables.
    #[inline]
    fn signal(&self, rgb: [u8; 3]) -> [f32; 3] {
        let lin = [
            self.linear[rgb[0] as usize],
            self.linear[rgb[1] as usize],
            self.linear[rgb[2] as usize],
        ];
        let wide = BT709_TO_BT2020.map(|row| row[0] * lin[0] + row[1] * lin[1] + row[2] * lin[2]);
        match &self.gain {
            None => wide.map(|c| {
                self.curve
                    .get(c)
                    .unwrap_or_else(|| pq_of_linear(f64::from(c), self.hdr.white) as f32)
            }),
            Some(gain) => {
                let scale = (self.hdr.white / HLG_PEAK) as f32;
                let display = wide.map(|c| c * scale);
                let y = KR * display[0] + (1.0 - KR - KB) * display[1] + KB * display[2];
                if y <= 0.0 {
                    return [0.0; 3];
                }
                let gain = gain
                    .get(y)
                    .unwrap_or_else(|| hlg_inverse_ootf_gain(f64::from(y)) as f32);
                display.map(|c| {
                    let e = c * gain;
                    self.curve
                        .get(e)
                        .unwrap_or_else(|| hlg_signal(f64::from(e)) as f32)
                })
            }
        }
    }
}

thread_local! {
    /// The tables of the last `Hdr` this thread converted with: a render uses one.
    static TABLES: std::cell::RefCell<Option<std::rc::Rc<Tables>>> = const { std::cell::RefCell::new(None) };
}

fn tables_for(hdr: Hdr) -> std::rc::Rc<Tables> {
    TABLES.with(|cell| {
        let mut held = cell.borrow_mut();
        match held.as_ref() {
            Some(tables) if tables.hdr == hdr => tables.clone(),
            _ => {
                let tables = std::rc::Rc::new(Tables::new(hdr));
                *held = Some(tables.clone());
                tables
            }
        }
    })
}

/// Y' (0 to 1) and Cb, Cr (-0.5 to 0.5) of an R'G'B' signal, with the BT.2020 non-constant-luminance coefficients.
#[inline]
fn ycbcr(rgb: [f32; 3]) -> (f32, f32, f32) {
    let y = KR * rgb[0] + (1.0 - KR - KB) * rgb[1] + KB * rgb[2];
    (
        y,
        (rgb[2] - y) / (2.0 * (1.0 - KB)),
        (rgb[0] - y) / (2.0 * (1.0 - KR)),
    )
}

/// The limited-range code of a luma value (0 to 1) or a chroma value (-0.5 to 0.5), in `bits` bits: luma from 64 to
/// 940 and chroma from 64 to 960 around 512 in 10 bits, and the same times 64 in 16.
#[inline]
fn code(value: f32, chroma: bool, bits: u32) -> u16 {
    let unit = (1_u32 << (bits - 8)) as f32;
    let v = if chroma {
        (128.0 + 224.0 * value.clamp(-0.5, 0.5)) * unit
    } else {
        (16.0 + 219.0 * value.clamp(0.0, 1.0)) * unit
    };
    (v + 0.5) as u16
}

/// The 10-bit alpha of an 8-bit one, as swscale scales it for the SDR formats (`encode::rgba_to_planes`): the level
/// times 257/64, rounded, and no more than 1023.
#[inline]
fn alpha_code(alpha: u8) -> u16 {
    (((u32::from(alpha) * 257 + 32) >> 6).min(1023)) as u16
}

/// Converts a tightly packed RGBA8 picture to `pix` as an HDR signal: the same layout `encode::rgba_to_planes` gives
/// (the planes one after another, rows packed, 16-bit little-endian samples), holding the picture placed as `hdr`
/// says. `pix` is one of the 10-bit formats, and `width` and `height` are even. Alpha is dropped unless the format has
/// a plane for it, which then holds the straight alpha as the SDR conversion writes it.
pub fn rgba_to_planes(
    rgba: &[u8],
    width: usize,
    height: usize,
    pix: Pix,
    hdr: Hdr,
) -> Result<Vec<u8>, String> {
    if !pix.is_ten_bit() {
        return Err(format!(
            "an HDR picture needs a 10-bit pixel format, not {}",
            pix.name()
        ));
    }
    if rgba.len() != width * height * 4 {
        return Err(format!(
            "frame has {} bytes, expected {} for {width}x{height} RGBA",
            rgba.len(),
            width * height * 4
        ));
    }
    if !width.is_multiple_of(2) || !height.is_multiple_of(2) {
        return Err(format!(
            "{width}x{height} has an odd side: video needs an even width and height"
        ));
    }
    let tables = tables_for(hdr);
    // P416 holds 16 bits a sample; every other format 10, which P210 keeps in the top bits of its 16.
    let bits = if pix == Pix::P416 { 16 } else { 10 };
    let shift = if pix == Pix::P210 { 6 } else { 0 };
    // How many pixels a chroma sample covers across and down.
    let (across, down) = match pix {
        Pix::Yuv420p10 => (2, 2),
        Pix::Yuv422p10 | Pix::P210 => (2, 1),
        _ => (1, 1),
    };
    let (chroma_width, chroma_height) = (width / across, height / down);
    let mut luma = vec![0_u16; width * height];
    let mut cb = vec![0_u16; chroma_width * chroma_height];
    let mut cr = vec![0_u16; chroma_width * chroma_height];
    // The chroma of each pixel of the row being read.
    let mut row_chroma = vec![(0.0_f32, 0.0_f32); width];
    // The chroma of the rows one row of samples covers, summed.
    let mut sums = vec![(0.0_f32, 0.0_f32); chroma_width];
    let weight = 1.0 / down as f32;
    for (y, row) in rgba.chunks_exact(width * 4).enumerate() {
        let luma_row = &mut luma[y * width..(y + 1) * width];
        for (x, px) in row.as_chunks::<4>().0.iter().enumerate() {
            let (l, b, r) = ycbcr(tables.signal([px[0], px[1], px[2]]));
            luma_row[x] = code(l, false, bits) << shift;
            row_chroma[x] = (b, r);
        }
        for (x, sum) in sums.iter_mut().enumerate() {
            let (b, r) = if across == 2 {
                // The sample sits on the even pixel: that pixel twice and its two neighbours once, the first
                // pixel of the row standing in for the neighbour it lacks.
                let (before, at, after) = (
                    row_chroma[(2 * x).saturating_sub(1)],
                    row_chroma[2 * x],
                    row_chroma[2 * x + 1],
                );
                (
                    (before.0 + 2.0 * at.0 + after.0) / 4.0,
                    (before.1 + 2.0 * at.1 + after.1) / 4.0,
                )
            } else {
                row_chroma[x]
            };
            sum.0 += b;
            sum.1 += r;
        }
        if (y + 1) % down == 0 {
            let at = (y / down) * chroma_width;
            for (x, sum) in sums.iter_mut().enumerate() {
                cb[at + x] = code(sum.0 * weight, true, bits) << shift;
                cr[at + x] = code(sum.1 * weight, true, bits) << shift;
                *sum = (0.0, 0.0);
            }
        }
    }

    let size: usize = pix
        .planes(width, height)
        .iter()
        .map(|(row, rows)| row * rows)
        .sum();
    let mut out = Vec::with_capacity(size);
    let mut put = |samples: &[u16]| {
        for s in samples {
            out.extend_from_slice(&s.to_le_bytes());
        }
    };
    put(&luma);
    if matches!(pix, Pix::P210 | Pix::P416) {
        // Semi-planar: one plane of Cb, Cr pairs.
        for (b, r) in cb.iter().zip(&cr) {
            put(&[*b, *r]);
        }
    } else {
        put(&cb);
        put(&cr);
    }
    if pix.has_alpha() {
        for px in rgba.as_chunks::<4>().0 {
            put(&[alpha_code(px[3])]);
        }
    }
    debug_assert_eq!(out.len(), size);
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    const PQ: Hdr = Hdr {
        curve: Curve::Pq,
        white: REFERENCE_WHITE,
    };
    const HLG: Hdr = Hdr {
        curve: Curve::Hlg,
        white: REFERENCE_WHITE,
    };

    /// Every 10-bit format the converter writes.
    const FORMATS: [Pix; 6] = [
        Pix::Yuv420p10,
        Pix::Yuv422p10,
        Pix::Yuv444p10,
        Pix::Yuva444p10,
        Pix::P210,
        Pix::P416,
    ];

    /// The 16-bit samples of plane `plane` of a converted picture.
    fn samples(planes: &[u8], pix: Pix, w: usize, h: usize, plane: usize) -> Vec<u16> {
        let layout = pix.planes(w, h);
        let start: usize = layout[..plane].iter().map(|(row, rows)| row * rows).sum();
        let (row, rows) = layout[plane];
        planes[start..start + row * rows]
            .as_chunks::<2>()
            .0
            .iter()
            .map(|b| u16::from_le_bytes(*b))
            .collect()
    }

    /// The Y', Cb and Cr codes of a flat `rgb` picture in `pix`, as 10-bit codes with their fraction (P210 and P416
    /// hold them times 64).
    fn flat_codes(rgb: [u8; 3], pix: Pix, hdr: Hdr) -> [f64; 3] {
        let (w, h) = (4, 4);
        let rgba: Vec<u8> = (0..w * h)
            .flat_map(|_| [rgb[0], rgb[1], rgb[2], 255])
            .collect();
        let planes = rgba_to_planes(&rgba, w, h, pix, hdr).unwrap();
        let unit = if matches!(pix, Pix::P210 | Pix::P416) {
            64.0
        } else {
            1.0
        };
        let (y, cb, cr) = if matches!(pix, Pix::P210 | Pix::P416) {
            let chroma = samples(&planes, pix, w, h, 1);
            (samples(&planes, pix, w, h, 0)[0], chroma[0], chroma[1])
        } else {
            (
                samples(&planes, pix, w, h, 0)[0],
                samples(&planes, pix, w, h, 1)[0],
                samples(&planes, pix, w, h, 2)[0],
            )
        };
        [y, cb, cr].map(|c| f64::from(c) / unit)
    }

    #[test]
    fn the_curve_names_are_pq_and_hlg() {
        assert_eq!(Curve::parse("pq"), Ok(Curve::Pq));
        assert_eq!(Curve::parse("HLG"), Ok(Curve::Hlg));
        let msg = Curve::parse("hdr10").unwrap_err();
        assert!(msg.contains("hdr10") && msg.contains("pq or hlg"), "{msg}");
        assert_eq!(Curve::Pq.ffmpeg_name(), "smpte2084");
        assert_eq!(Curve::Hlg.ffmpeg_name(), "arib-std-b67");
    }

    /// The reference levels of ITU-R BT.2408: white at 203 nits is 58% of the PQ signal and 75% of the HLG signal.
    #[test]
    fn white_sits_at_the_reference_levels() {
        let white = [255; 3];
        for c in signal(PQ, white) {
            assert!((c - 0.5807).abs() < 0.001, "pq {c}");
        }
        for c in signal(HLG, white) {
            assert!((c - 0.75).abs() < 0.001, "hlg {c}");
        }
        // The top of each curve.
        let top = |curve: Curve| Hdr {
            curve,
            white: curve.max_white(),
        };
        for c in signal(top(Curve::Pq), white) {
            assert!((c - 1.0).abs() < 1e-6, "pq at 10000 nits {c}");
        }
        for c in signal(top(Curve::Hlg), white) {
            assert!((c - 1.0).abs() < 1e-6, "hlg at 1000 nits {c}");
        }
        // Black.
        for hdr in [PQ, HLG, top(Curve::Pq), top(Curve::Hlg)] {
            for c in signal(hdr, [0; 3]) {
                assert!(c.abs() < 1e-5, "{hdr:?} black {c}");
            }
        }
    }

    #[test]
    fn the_grey_levels_climb() {
        for hdr in [PQ, HLG] {
            let tables = Tables::new(hdr);
            let (mut last, mut last_table) = (-1.0, -1.0);
            for level in 0..=255_u8 {
                let exact = signal(hdr, [level; 3])[0];
                let table = tables.signal([level; 3])[0];
                assert!(exact > last, "{hdr:?} level {level}: {exact} after {last}");
                assert!(
                    table > last_table,
                    "{hdr:?} level {level}: {table} after {last_table}"
                );
                (last, last_table) = (exact, table);
            }
        }
    }

    /// The tables give what the formulas give, to within half a 10-bit code (1/1752 of the 876 codes of the signal).
    #[test]
    fn the_tables_agree_with_the_formulas() {
        let half_a_code = 0.5 / 876.0;
        for hdr in [
            PQ,
            HLG,
            Hdr {
                curve: Curve::Pq,
                white: 1.0,
            },
            Hdr {
                curve: Curve::Pq,
                white: 10000.0,
            },
            Hdr {
                curve: Curve::Hlg,
                white: 1.0,
            },
            Hdr {
                curve: Curve::Hlg,
                white: 1000.0,
            },
        ] {
            let tables = Tables::new(hdr);
            let mut worst = 0.0_f64;
            // Every grey, the dark end of each primary and secondary, and a sweep through the cube.
            let mut colours: Vec<[u8; 3]> = (0..=255).map(|v| [v; 3]).collect();
            for v in 0..=255_u8 {
                colours.extend([[v, 0, 0], [0, v, 0], [0, 0, v], [v, v, 0], [0, v, v], [v, 0, v]]);
            }
            for r in (0..=255).step_by(15) {
                for g in (0..=255).step_by(15) {
                    for b in (0..=255).step_by(15) {
                        colours.push([r as u8, g as u8, b as u8]);
                    }
                }
            }
            for rgb in colours {
                let exact = signal(hdr, rgb);
                let table = tables.signal(rgb);
                for (e, t) in exact.into_iter().zip(table) {
                    let off = (e - f64::from(t)).abs();
                    assert!(off < half_a_code, "{hdr:?} {rgb:?}: {e} vs {t}");
                    worst = worst.max(off);
                }
            }
            // Far inside the limit, not just under it.
            assert!(worst < half_a_code / 10.0, "{hdr:?}: off by {worst}");
        }
    }

    /// The Y', Cb, Cr codes of an 8-bit sRGB colour, with their fraction, written out here from the standards and
    /// sharing nothing with the converter: IEC 61966-2-1 (sRGB), ITU-R BT.2087 (the primaries), SMPTE ST 2084 and
    /// ITU-R BT.2100 (the curves), ITU-R BT.2020 (the luma coefficients and the 10-bit limited range).
    fn reference_codes(rgb: [u8; 3], curve: Curve, white: f64) -> [f64; 3] {
        let decode = |level: u8| {
            let v = f64::from(level) / 255.0;
            if v <= 0.04045 {
                v / 12.92
            } else {
                ((v + 0.055) / 1.055).powf(2.4)
            }
        };
        let [r, g, b] = rgb.map(decode);
        let wide = [
            0.6274 * r + 0.3293 * g + 0.0433 * b,
            0.0691 * r + 0.9195 * g + 0.0114 * b,
            0.0164 * r + 0.0880 * g + 0.8956 * b,
        ];
        let encoded = match curve {
            Curve::Pq => wide.map(|c| {
                let y = (c * white / 10000.0).powf(0.1593017578125);
                ((0.8359375 + 18.8515625 * y) / (1.0 + 18.6875 * y)).powf(78.84375)
            }),
            Curve::Hlg => {
                let display = wide.map(|c| c * white / 1000.0);
                let luminance = 0.2627 * display[0] + 0.6780 * display[1] + 0.0593 * display[2];
                display.map(|c| {
                    let scene = if luminance > 0.0 {
                        c * luminance.powf((1.0 - 1.2) / 1.2)
                    } else {
                        0.0
                    };
                    if scene <= 1.0 / 12.0 {
                        (3.0 * scene).sqrt()
                    } else {
                        0.17883277 * (12.0 * scene - 0.28466892).ln() + 0.55991073
                    }
                })
            }
        };
        let luma = 0.2627 * encoded[0] + 0.6780 * encoded[1] + 0.0593 * encoded[2];
        let cb = (encoded[2] - luma) / 1.8814;
        let cr = (encoded[0] - luma) / 1.4746;
        [64.0 + 876.0 * luma, 512.0 + 896.0 * cb, 512.0 + 896.0 * cr]
    }

    #[test]
    fn the_primaries_land_on_the_codes_of_the_standards() {
        for hdr in [
            PQ,
            HLG,
            Hdr {
                curve: Curve::Pq,
                white: 1000.0,
            },
            Hdr {
                curve: Curve::Hlg,
                white: 400.0,
            },
        ] {
            for rgb in [
                [255, 0, 0],
                [0, 255, 0],
                [0, 0, 255],
                [255, 255, 255],
                [128, 128, 128],
                [200, 30, 90],
            ] {
                let want = reference_codes(rgb, hdr.curve, hdr.white);
                for pix in FORMATS {
                    let got = flat_codes(rgb, pix, hdr);
                    // A whole code where the format holds 10 bits; P416 holds the fraction too.
                    let tolerance = if pix == Pix::P416 { 0.1 } else { 0.51 };
                    for (g, w) in got.into_iter().zip(want) {
                        assert!(
                            (g - w).abs() <= tolerance,
                            "{hdr:?} {rgb:?} {}: {got:?} vs {want:?}",
                            pix.name()
                        );
                    }
                }
            }
        }
        // A saturated red is not grey: the reference itself must tell the primaries apart.
        let red = reference_codes([255, 0, 0], Curve::Pq, 203.0);
        assert!(red[2] > 600.0 && red[1] < 500.0, "{red:?}");
    }

    #[test]
    fn white_has_the_luma_code_of_its_level() {
        // 64 + 876 * 0.5807 and 64 + 876 * 0.75.
        assert_eq!(flat_codes([255; 3], Pix::Yuv420p10, PQ), [573.0, 512.0, 512.0]);
        assert_eq!(flat_codes([255; 3], Pix::Yuv420p10, HLG), [721.0, 512.0, 512.0]);
        assert_eq!(flat_codes([0; 3], Pix::Yuv420p10, PQ), [64.0, 512.0, 512.0]);
        assert_eq!(flat_codes([0; 3], Pix::Yuv420p10, HLG), [64.0, 512.0, 512.0]);
    }

    #[test]
    fn a_grey_ramp_stays_neutral_in_every_format() {
        let (w, h) = (256_usize, 4_usize);
        let rgba: Vec<u8> = (0..w * h)
            .flat_map(|p| {
                let v = (p % w) as u8;
                [v, v, v, 255]
            })
            .collect();
        for hdr in [PQ, HLG] {
            for pix in FORMATS {
                let planes = rgba_to_planes(&rgba, w, h, pix, hdr).unwrap();
                let unit = if matches!(pix, Pix::P210 | Pix::P416) {
                    64
                } else {
                    1
                };
                let chroma_planes = if matches!(pix, Pix::P210 | Pix::P416) {
                    1..2
                } else {
                    1..3
                };
                for plane in chroma_planes {
                    for c in samples(&planes, pix, w, h, plane) {
                        let off = (i32::from(c) - 512 * unit).abs();
                        assert!(off <= unit, "{hdr:?} {} plane {plane}: {c}", pix.name());
                    }
                }
                let luma = samples(&planes, pix, w, h, 0);
                assert!(
                    luma[..w].windows(2).all(|pair| pair[0] <= pair[1]),
                    "{hdr:?} {}: the luma of the ramp falls",
                    pix.name()
                );
            }
        }
    }

    /// A chroma sample sits on the even pixel of its pair: a red column on an odd pixel is a quarter of the sample
    /// on each side of it, where a sample at the middle of its pair would take half of it and its neighbour none.
    #[test]
    fn subsampled_chroma_sits_on_the_even_pixel() {
        let (w, h) = (8_usize, 2_usize);
        // Black, with column 3 red.
        let rgba: Vec<u8> = (0..w * h)
            .flat_map(|p| if p % w == 3 { [255, 0, 0, 255] } else { [0, 0, 0, 255] })
            .collect();
        let red = reference_codes([255, 0, 0], Curve::Pq, 203.0);
        for pix in [Pix::Yuv420p10, Pix::Yuv422p10] {
            let planes = rgba_to_planes(&rgba, w, h, pix, PQ).unwrap();
            for (plane, at) in [(1, 1), (2, 2)] {
                let quarter = 512.0 + (red[at] - 512.0) / 4.0;
                let got = samples(&planes, pix, w, h, plane);
                for (x, c) in got.iter().enumerate().take(4) {
                    let want = if x == 1 || x == 2 { quarter } else { 512.0 };
                    assert!((f64::from(*c) - want).abs() <= 0.51, "{} sample {x}: {c} vs {want}", pix.name());
                }
            }
        }
        // The first sample of a row has no pixel before it: the first pixel stands in, so a red first column is
        // three quarters of it.
        let edge: Vec<u8> = (0..w * h)
            .flat_map(|p| if p % w == 0 { [255, 0, 0, 255] } else { [0, 0, 0, 255] })
            .collect();
        let planes = rgba_to_planes(&edge, w, h, Pix::Yuv420p10, PQ).unwrap();
        let cr = samples(&planes, Pix::Yuv420p10, w, h, 2);
        assert!((f64::from(cr[0]) - (512.0 + (red[2] - 512.0) * 0.75)).abs() <= 0.51, "{}", cr[0]);
        assert_eq!(cr[1], 512);
        // Red beside blue, pixel by pixel.
        let rgba: Vec<u8> = (0..w * h)
            .flat_map(|p| if p % 2 == 0 { [255, 0, 0, 255] } else { [0, 0, 255, 255] })
            .collect();
        let blue = reference_codes([0, 0, 255], Curve::Pq, 203.0);
        // 4:4:4 keeps each pixel's own.
        let planes = rgba_to_planes(&rgba, w, h, Pix::Yuv444p10, PQ).unwrap();
        let cr = samples(&planes, Pix::Yuv444p10, w, h, 2);
        assert!((f64::from(cr[0]) - red[2]).abs() <= 0.51 && (f64::from(cr[1]) - blue[2]).abs() <= 0.51);
    }

    /// The alpha plane is the one the SDR conversion writes, and the colour planes do not depend on the alpha.
    #[test]
    fn the_alpha_plane_is_the_sdr_conversions() {
        let (w, h) = (256_usize, 2_usize);
        let rgba: Vec<u8> = (0..w * h)
            .flat_map(|p| [200, 120, 40, (p % w) as u8])
            .collect();
        let opaque: Vec<u8> = (0..w * h).flat_map(|_| [200, 120, 40, 255]).collect();
        let pix = Pix::Yuva444p10;
        let hdr = rgba_to_planes(&rgba, w, h, pix, PQ).unwrap();
        let sdr = crate::encode::rgba_to_planes(&rgba, w as u32, h as u32, pix).unwrap();
        assert_eq!(hdr.len(), sdr.len());
        assert_eq!(samples(&hdr, pix, w, h, 3), samples(&sdr, pix, w, h, 3));
        let solid = rgba_to_planes(&opaque, w, h, pix, PQ).unwrap();
        for plane in 0..3 {
            assert_eq!(samples(&hdr, pix, w, h, plane), samples(&solid, pix, w, h, plane));
        }
    }

    #[test]
    fn the_planes_have_the_layout_of_the_sdr_conversion() {
        let (w, h) = (8_usize, 6_usize);
        let rgba = vec![90_u8; w * h * 4];
        for pix in FORMATS {
            let hdr = rgba_to_planes(&rgba, w, h, pix, HLG).unwrap();
            let sdr = crate::encode::rgba_to_planes(&rgba, w as u32, h as u32, pix).unwrap();
            assert_eq!(hdr.len(), sdr.len(), "{}", pix.name());
        }
    }

    #[test]
    fn eight_bit_formats_and_wrong_sizes_are_refused() {
        let rgba = vec![0_u8; 4 * 4 * 4];
        for pix in [Pix::Yuv420p, Pix::Yuv444p, Pix::Yuva420p, Pix::Rgb8] {
            let msg = rgba_to_planes(&rgba, 4, 4, pix, PQ).unwrap_err();
            assert!(msg.contains("10-bit") && msg.contains(pix.name()), "{msg}");
        }
        assert!(rgba_to_planes(&rgba, 4, 2, Pix::Yuv420p10, PQ).is_err());
        assert!(rgba_to_planes(&rgba[..36], 3, 3, Pix::Yuv420p10, PQ).is_err());
    }
}
