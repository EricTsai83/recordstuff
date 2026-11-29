//! Where a window's picture goes in the recording's fixed frame (plan 103, D13): the recording keeps the size it
//! started at, and a window resized since is scaled to fit, kept in proportion and centered, with black bars.

/// A rectangle in the recording's pixels.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Placement {
    pub x: u32,
    pub y: u32,
    pub width: u32,
    pub height: u32,
}

/// `source` (a width and height in any unit, both above zero) fitted into `width` by `height` pixels: as large as fits
/// in proportion, centered. Sizes and offsets are even, so a 4:2:0 picture's colour samples line up with the bars.
/// A source of no size fills the frame.
pub fn letterbox(source: (f64, f64), width: u32, height: u32) -> Placement {
    let whole = Placement { x: 0, y: 0, width, height };
    let (source_width, source_height) = source;
    if !(source_width > 0.0 && source_height > 0.0 && source_width.is_finite() && source_height.is_finite()) || width < 2 || height < 2 {
        return whole;
    }
    let scale = (f64::from(width) / source_width).min(f64::from(height) / source_height);
    let even = |value: f64, limit: u32| ((value / 2.0).round() as u32 * 2).clamp(2, limit & !1);
    let fitted_width = even(source_width * scale, width);
    let fitted_height = even(source_height * scale, height);
    let offset = |room: u32, used: u32| (room.saturating_sub(used) / 4) * 2;
    Placement { x: offset(width, fitted_width), y: offset(height, fitted_height), width: fitted_width, height: fitted_height }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_size_it_started_at_fills_the_frame() {
        assert_eq!(letterbox((636.0, 430.0), 636, 430), Placement { x: 0, y: 0, width: 636, height: 430 });
        assert_eq!(letterbox((318.0, 215.0), 636, 430), Placement { x: 0, y: 0, width: 636, height: 430 }, "half the size, same shape");
    }

    #[test]
    fn a_wider_window_gets_bars_above_and_below() {
        // Step 0's resize: 640 by 432 points, then 900 by 432, into 636 by 430.
        let placed = letterbox((900.0, 432.0), 636, 430);
        assert_eq!((placed.x, placed.width), (0, 636));
        assert_eq!(placed.height, 306);
        assert_eq!(placed.y, 62, "centered: (430 - 306) / 2");
    }

    #[test]
    fn a_taller_window_gets_bars_left_and_right() {
        let placed = letterbox((400.0, 632.0), 636, 430);
        assert_eq!((placed.y, placed.height), (0, 430));
        assert_eq!(placed.width, 272);
        assert_eq!(placed.x, 182);
    }

    #[test]
    fn everything_is_even_and_inside() {
        for (w, h) in [(1.0, 1.0), (3.0, 1000.0), (1000.0, 3.0), (1919.0, 1081.0), (7.0, 5.0)] {
            for (width, height) in [(1920, 1080), (636, 430), (1080, 1920), (2, 2)] {
                let placed = letterbox((w, h), width, height);
                assert!([placed.x, placed.y, placed.width, placed.height].iter().all(|v| v.is_multiple_of(2)), "{placed:?}");
                assert!(placed.x + placed.width <= width && placed.y + placed.height <= height, "{placed:?} in {width}x{height}");
                assert!(placed.width >= 2 && placed.height >= 2);
            }
        }
    }

    #[test]
    fn a_source_of_no_size_fills_the_frame() {
        assert_eq!(letterbox((0.0, 100.0), 640, 480), Placement { x: 0, y: 0, width: 640, height: 480 });
        assert_eq!(letterbox((f64::NAN, 100.0), 640, 480), Placement { x: 0, y: 0, width: 640, height: 480 });
    }
}
