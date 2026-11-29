//! A cache of pictures bounded by their bytes, trimmed between frames only, so a frame that needs more than the bound
//! never evicts what it is drawing.

use std::collections::{HashMap, HashSet};
use std::hash::Hash;

pub(super) struct FrameCache<K, V> {
    map: HashMap<K, (V, usize)>,
    /// The keys the frame being drawn has used.
    used: HashSet<K>,
    bytes: usize,
    cap: usize,
}

impl<K: Hash + Eq + Clone, V> FrameCache<K, V> {
    pub(super) fn new(cap: usize) -> Self {
        FrameCache { map: HashMap::new(), used: HashSet::new(), bytes: 0, cap }
    }

    /// The value of `key`, marked as used by this frame.
    pub(super) fn get(&mut self, key: &K) -> Option<&V> {
        let (value, _) = self.map.get(key)?;
        self.used.insert(key.clone());
        Some(value)
    }

    /// Keeps `value` (`bytes` of pixels) for `key`, used by this frame.
    pub(super) fn insert(&mut self, key: K, value: V, bytes: usize) {
        self.used.insert(key.clone());
        if let Some((_, old)) = self.map.insert(key, (value, bytes)) {
            self.bytes -= old;
        }
        self.bytes += bytes;
    }

    /// Starts a frame: past the bound, only what the frame before used is kept.
    pub(super) fn begin_frame(&mut self) {
        if self.bytes > self.cap {
            let used = &self.used;
            self.map.retain(|key, _| used.contains(key));
            self.bytes = self.map.values().map(|(_, bytes)| bytes).sum();
        }
        self.used.clear();
    }

    pub(super) fn clear(&mut self) {
        self.map.clear();
        self.used.clear();
        self.bytes = 0;
    }

    pub(super) fn bytes(&self) -> usize {
        self.bytes
    }
}

#[cfg(test)]
mod tests {
    use super::FrameCache;

    #[test]
    fn a_new_value_every_frame_stays_within_the_bound() {
        let mut cache = FrameCache::new(100);
        for frame in 0..1000 {
            cache.begin_frame();
            cache.insert(frame, (), 30);
            assert!(cache.bytes() <= 100 + 30, "{} bytes after frame {frame}", cache.bytes());
        }
    }

    /// A frame that needs more than the bound keeps all of it, within the frame and into the next one that uses it.
    #[test]
    fn a_frame_never_evicts_what_it_draws() {
        let mut cache = FrameCache::new(100);
        for frame in 0..3 {
            cache.begin_frame();
            for key in 0..9 {
                if cache.get(&key).is_none() {
                    assert_eq!(frame, 0, "{key} was made again in frame {frame}");
                    cache.insert(key, (), 30);
                }
            }
        }
        assert_eq!(cache.bytes(), 270);
    }
}
