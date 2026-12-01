//! Window thumbnails for the Recording Studio's window grid (plan 103, step 4): a small picture of one window, covered
//! or not, as rows of BGRA pixels, which main encodes for the page. Each platform takes the picture its own way
//! (mac/thumbnail.rs, win/thumbnail.rs); this module fits the size, puts the pixels in one layout and scales them down.

/// A window's picture: `width`×`height` pixels, rows packed, four bytes per pixel in B, G, R, A order.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Thumbnail {
    pub width: u32,
    pub height: u32,
    pub bgra: Vec<u8>,
}

/// The largest size within `max_width`×`max_height` with `width`×`height`'s proportions, never enlarged and at least
/// one pixel each way. A zero source or bound gives 1×1.
pub fn fit(width: f64, height: f64, max_width: u32, max_height: u32) -> (u32, u32) {
    if !(width > 0.0 && height > 0.0) || max_width == 0 || max_height == 0 {
        return (1, 1);
    }
    let scale = (f64::from(max_width) / width).min(f64::from(max_height) / height).min(1.0);
    let side = |length: f64| ((length * scale).round() as u32).max(1);
    (side(width).min(max_width), side(height).min(max_height))
}

/// Where B, G, R and A sit within each source pixel's four bytes.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Layout {
    pub b: usize,
    pub g: usize,
    pub r: usize,
    /// None when the source has no alpha (or skips it): the picture is opaque.
    pub a: Option<usize>,
}

impl Layout {
    pub const BGRA: Layout = Layout { b: 0, g: 1, r: 2, a: Some(3) };
    /// GDI's 32-bit DIBs: B, G, R and an unused byte.
    pub const BGRX: Layout = Layout { b: 0, g: 1, r: 2, a: None };
}

/// Rows of `bytes_per_row` bytes (at least `width` × 4) in `layout`, packed into a BGRA thumbnail. None when `data` is
/// too short for the rows it claims.
pub fn pack(data: &[u8], width: u32, height: u32, bytes_per_row: usize, layout: Layout) -> Option<Thumbnail> {
    let (w, h) = (width as usize, height as usize);
    if w == 0 || h == 0 || bytes_per_row < w * 4 || data.len() < bytes_per_row * (h - 1) + w * 4 {
        return None;
    }
    let mut bgra = Vec::with_capacity(w * h * 4);
    for row in data.chunks(bytes_per_row).take(h) {
        for pixel in row[..w * 4].as_chunks::<4>().0 {
            bgra.extend_from_slice(&[pixel[layout.b], pixel[layout.g], pixel[layout.r], layout.a.map_or(255, |a| pixel[a])]);
        }
    }
    Some(Thumbnail { width, height, bgra })
}

/// `source` scaled to fit `max_width`×`max_height` by averaging the pixels each output pixel covers (a box filter);
/// returned as it is when it already fits.
pub fn shrink(source: Thumbnail, max_width: u32, max_height: u32) -> Thumbnail {
    let (width, height) = fit(f64::from(source.width), f64::from(source.height), max_width, max_height);
    if width == source.width && height == source.height {
        return source;
    }
    let (sw, sh) = (source.width as usize, source.height as usize);
    let (w, h) = (width as usize, height as usize);
    let mut bgra = Vec::with_capacity(w * h * 4);
    for y in 0..h {
        let (top, bottom) = (y * sh / h, ((y + 1) * sh / h).max(y * sh / h + 1));
        for x in 0..w {
            let (left, right) = (x * sw / w, ((x + 1) * sw / w).max(x * sw / w + 1));
            // Wide enough for a whole 16K picture shrunk to one pixel (review pass 1).
            let mut sum = [0u64; 4];
            for sy in top..bottom {
                let start = (sy * sw + left) * 4;
                for pixel in source.bgra[start..start + (right - left) * 4].as_chunks::<4>().0 {
                    for (total, &value) in sum.iter_mut().zip(pixel) {
                        *total += u64::from(value);
                    }
                }
            }
            let count = ((bottom - top) * (right - left)) as u64;
            bgra.extend(sum.iter().map(|&total| ((total + count / 2) / count) as u8));
        }
    }
    Thumbnail { width, height, bgra }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn fits_within_the_bounds_keeping_proportions_and_never_enlarges() {
        assert_eq!(fit(1600.0, 900.0, 320, 200), (320, 180));
        assert_eq!(fit(900.0, 1600.0, 320, 200), (113, 200));
        assert_eq!(fit(200.0, 100.0, 320, 200), (200, 100));
        assert_eq!(fit(5000.0, 1.0, 320, 200), (320, 1));
        assert_eq!(fit(0.0, 100.0, 320, 200), (1, 1));
        assert_eq!(fit(100.0, 100.0, 0, 200), (1, 1));
    }

    #[test]
    fn packs_padded_rows_into_bgra_whatever_the_source_order() {
        // Two pixels a row, each row padded to 12 bytes; source order A, R, G, B.
        let argb = Layout { a: Some(0), r: 1, g: 2, b: 3 };
        let data = [9, 1, 2, 3, 8, 4, 5, 6, 0, 0, 0, 0, 7, 10, 11, 12, 6, 13, 14, 15, 0, 0, 0, 0];
        let packed = pack(&data, 2, 2, 12, argb).unwrap();
        assert_eq!(packed.bgra, vec![3, 2, 1, 9, 6, 5, 4, 8, 12, 11, 10, 7, 15, 14, 13, 6]);
        // A source without alpha is opaque.
        let bgrx = pack(&[1, 2, 3, 0, 4, 5, 6, 0], 2, 1, 8, Layout::BGRX).unwrap();
        assert_eq!(bgrx.bgra, vec![1, 2, 3, 255, 4, 5, 6, 255]);
        // Too short for the rows it claims, or rows narrower than the width.
        assert_eq!(pack(&data[..19], 2, 2, 12, argb), None);
        // The last row needs no padding.
        assert!(pack(&data[..20], 2, 2, 12, argb).is_some());
        assert_eq!(pack(&data, 4, 1, 12, argb), None);
    }

    #[test]
    fn shrinks_by_averaging_and_leaves_a_picture_that_fits() {
        // 4×2: a left half of value 0 and a right half of value 200, shrunk to 2×1.
        let mut bgra = Vec::new();
        for _ in 0..2 {
            for x in 0..4 {
                let v = if x < 2 { 0 } else { 200 };
                bgra.extend_from_slice(&[v, v, v, 255]);
            }
        }
        let shrunk = shrink(Thumbnail { width: 4, height: 2, bgra }, 2, 2);
        assert_eq!((shrunk.width, shrunk.height), (2, 1));
        assert_eq!(shrunk.bgra, vec![0, 0, 0, 255, 200, 200, 200, 255]);
        let small = Thumbnail { width: 2, height: 1, bgra: vec![1; 8] };
        assert_eq!(shrink(small.clone(), 320, 200), small);
    }

    #[test]
    fn shrinks_a_whole_8k_picture_to_one_pixel_without_overflowing() {
        let source = Thumbnail { width: 7680, height: 4320, bgra: vec![255; 7680 * 4320 * 4] };
        assert_eq!(shrink(source, 1, 1).bgra, vec![255, 255, 255, 255]);
    }

    #[test]
    fn shrinks_sizes_that_do_not_divide_evenly_without_reading_past_a_row() {
        let source = Thumbnail { width: 7, height: 5, bgra: (0..7 * 5 * 4).map(|i| i as u8).collect() };
        let shrunk = shrink(source, 3, 3);
        assert_eq!((shrunk.width, shrunk.height), (3, 2));
        assert_eq!(shrunk.bgra.len(), 3 * 2 * 4);
    }
}
