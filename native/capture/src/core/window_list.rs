//! The windows a person can pick to record (plan 103, step 3): what each platform's window list reports, and the one
//! rule that keeps only real, visible app windows. The window server lists hundreds of windows, most of them helpers
//! (step 0, 2026-11-30: about 350 on a Mac, many 64x64 input method windows and invisible ones), so only a window on
//! screen, at the normal level, opaque enough to see, owned by an app and at least `MIN_WIDTH` by `MIN_HEIGHT` is kept.
//! A minimized window is not on screen and is never listed (D18). Main leaves RecordStuff's own windows out.

/// Narrower or lower windows are helpers (input method candidates, tooltips, drag images), never a window to record.
pub const MIN_WIDTH: f64 = 100.0;
pub const MIN_HEIGHT: f64 = 60.0;

/// A window as a platform lists it, front to back, before the rule.
#[derive(Clone, Debug, PartialEq)]
pub struct Candidate {
    pub id: u64,
    pub pid: i32,
    /// 0 is the normal level (kCGNormalWindowLevel); a Windows window that passed its own checks is listed at 0.
    pub layer: i64,
    /// 0 is invisible.
    pub alpha: f64,
    pub on_screen: bool,
    pub title: String,
    pub frame: Frame,
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Frame {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

/// A window that can be picked, with its app: its bundle ID on macOS or executable path on Windows (`app_id`), its
/// name, and where it is installed. `order` is 0 for the frontmost.
#[derive(Clone, Debug, PartialEq)]
pub struct ListedWindow {
    pub id: u64,
    pub pid: i32,
    pub app_id: String,
    pub app_name: String,
    pub app_path: String,
    pub title: String,
    pub frame: Frame,
    pub order: u32,
}

/// Whether `candidate` is a window a person would pick.
pub fn pickable(candidate: &Candidate) -> bool {
    candidate.on_screen
        && candidate.layer == 0
        && candidate.alpha > 0.0
        && candidate.pid > 0
        && candidate.frame.width >= MIN_WIDTH
        && candidate.frame.height >= MIN_HEIGHT
}

/// The pickable candidates, front to back as listed, each with its app as `app` finds it; a window whose app cannot be
/// found (it quit while listing) is left out.
pub fn pick(candidates: Vec<Candidate>, mut app: impl FnMut(i32) -> Option<(String, String, String)>) -> Vec<ListedWindow> {
    candidates
        .into_iter()
        .filter(pickable)
        .filter_map(|candidate| {
            let (app_id, app_name, app_path) = app(candidate.pid)?;
            Some((candidate, app_id, app_name, app_path))
        })
        .enumerate()
        .map(|(order, (candidate, app_id, app_name, app_path))| ListedWindow {
            id: candidate.id,
            pid: candidate.pid,
            app_id,
            app_name,
            app_path,
            title: candidate.title,
            frame: candidate.frame,
            order: order as u32,
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn window(id: u64) -> Candidate {
        Candidate {
            id,
            pid: 500,
            layer: 0,
            alpha: 1.0,
            on_screen: true,
            title: format!("window {id}"),
            frame: Frame { x: 0.0, y: 0.0, width: 800.0, height: 600.0 },
        }
    }
    fn app(pid: i32) -> Option<(String, String, String)> {
        (pid == 500).then(|| ("com.google.Chrome".into(), "Google Chrome".into(), "/Applications/Google Chrome.app".into()))
    }

    #[test]
    fn keeps_visible_app_windows_front_to_back_and_numbers_them_after_the_rule() {
        let helper = Candidate { frame: Frame { width: 64.0, height: 64.0, ..window(2).frame }, ..window(2) };
        let listed = pick(vec![window(1), helper, window(3)], app);
        assert_eq!(listed.iter().map(|w| (w.id, w.order)).collect::<Vec<_>>(), vec![(1, 0), (3, 1)]);
        assert_eq!(listed[0].app_id, "com.google.Chrome");
        assert_eq!(listed[0].title, "window 1");
    }

    #[test]
    fn leaves_out_helpers_minimized_invisible_and_ownerless_windows() {
        let cases = [
            Candidate { on_screen: false, ..window(1) },
            Candidate { layer: 25, ..window(2) },
            Candidate { alpha: 0.0, ..window(3) },
            Candidate { pid: 0, ..window(4) },
            Candidate { frame: Frame { width: 99.0, ..window(5).frame }, ..window(5) },
            Candidate { frame: Frame { height: 59.0, ..window(6).frame }, ..window(6) },
        ];
        for case in cases {
            assert!(!pickable(&case), "{case:?}");
        }
        assert!(pickable(&Candidate { title: String::new(), ..window(7) }), "an untitled window is still a window");
    }

    #[test]
    fn leaves_out_a_window_whose_app_is_gone() {
        assert!(pick(vec![Candidate { pid: 900, ..window(1) }], app).is_empty());
    }
}
