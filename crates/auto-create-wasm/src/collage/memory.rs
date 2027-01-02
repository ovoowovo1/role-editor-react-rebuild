use std::collections::HashMap;
use crate::rng::{clamp_f64, clamp_i32};
use super::types::MemStat;

pub struct ExperienceMemory {
    source_stats: Vec<MemStat>,
    color_stats: HashMap<u64, MemStat>,
}

impl ExperienceMemory {
    pub fn new(n_sources: usize) -> Self {
        Self {
            source_stats: vec![MemStat::default(); n_sources],
            color_stats: HashMap::new(),
        }
    }

    #[inline]
    pub(super) fn color_bin(color: [f64; 3]) -> u32 {
        let r = clamp_i32((clamp_f64(color[0], 0.0, 255.0) / 16.0).floor() as i32, 0, 15) as u32;
        let g = clamp_i32((clamp_f64(color[1], 0.0, 255.0) / 16.0).floor() as i32, 0, 15) as u32;
        let b = clamp_i32((clamp_f64(color[2], 0.0, 255.0) / 16.0).floor() as i32, 0, 15) as u32;
        (r << 8) | (g << 4) | b
    }

    #[inline]
    fn stat_bonus(stat: MemStat) -> f64 {
        if stat.trials <= 0 {
            return 1.0;
        }
        let trials = (stat.trials as f64).max(1.0);
        let accept_rate = (stat.accepted as f64).max(0.0) / trials;
        let avg_gain = stat.gain_sum / trials;
        let gain_bonus = (clamp_f64(avg_gain + stat.ema_gain, -0.01, 0.01) * 150.0).tanh();
        clamp_f64(1.0 + 0.55 * accept_rate + 0.65 * gain_bonus, 0.35, 2.75)
    }

    #[inline]
    pub fn source_multiplier_for_bin(&self, source_idx: usize, bin: u32) -> f64 {
        let g = Self::stat_bonus(self.source_stats[source_idx]);
        let key = ((source_idx as u64) << 16) | (bin as u64);
        let c = self
            .color_stats
            .get(&key)
            .copied()
            .map(Self::stat_bonus)
            .unwrap_or(1.0);
        g * c
    }

    pub fn note_trial(&mut self, source_idx: usize, color: [f64; 3], accepted: bool, gain_mse: f64) {
        let s = &mut self.source_stats[source_idx];
        s.trials += 1;
        if accepted {
            s.accepted += 1;
        }
        s.gain_sum += gain_mse;
        s.ema_gain = s.ema_gain * 0.92 + gain_mse * 0.08;

        let bin = Self::color_bin(color);
        let key = ((source_idx as u64) << 16) | (bin as u64);
        let c = self.color_stats.entry(key).or_default();
        c.trials += 1;
        if accepted {
            c.accepted += 1;
        }
        c.gain_sum += gain_mse;
        c.ema_gain = c.ema_gain * 0.9 + gain_mse * 0.1;
    }

    pub fn source_stats_slice(&self) -> &[MemStat] {
        &self.source_stats
    }

    pub fn color_stats_len(&self) -> usize {
        self.color_stats.len()
    }

    pub fn color_stats_iter(&self) -> impl Iterator<Item = (u64, MemStat)> + '_ {
        self.color_stats.iter().map(|(&k, &v)| (k, v))
    }

    pub fn restore_stats(&mut self, source_stats: &[MemStat], color_stats: &[(u64, MemStat)]) {
        let copy_len = self.source_stats.len().min(source_stats.len());
        self.source_stats[..copy_len].copy_from_slice(&source_stats[..copy_len]);
        for s in &mut self.source_stats[copy_len..] {
            *s = MemStat::default();
        }
        self.color_stats.clear();
        for &(k, v) in color_stats {
            self.color_stats.insert(k, v);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn memory_records_trials_and_restores_roundtrip() {
        let mut mem = ExperienceMemory::new(2);
        let bin = ExperienceMemory::color_bin([255.0, 128.0, 0.0]);
        assert!((mem.source_multiplier_for_bin(0, bin) - 1.0).abs() < 1e-9);

        mem.note_trial(0, [255.0, 128.0, 0.0], true, 0.005);
        assert!(mem.source_multiplier_for_bin(0, bin) > 1.0);
        assert_eq!(mem.color_stats_len(), 1);

        let src_snapshot = mem.source_stats_slice().to_vec();
        let color_snapshot: Vec<(u64, MemStat)> = mem.color_stats_iter().collect();

        let mut restored = ExperienceMemory::new(2);
        restored.restore_stats(&src_snapshot, &color_snapshot);
        assert!(
            (restored.source_multiplier_for_bin(0, bin) - mem.source_multiplier_for_bin(0, bin)).abs()
                < 1e-12
        );
    }
}
