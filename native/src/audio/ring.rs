#[derive(Debug)]
pub struct SampleRing {
    capacity: usize,
    samples: Vec<i16>,
}

impl SampleRing {
    pub fn new(capacity: usize) -> Self {
        Self {
            capacity: capacity.max(1),
            samples: Vec::new(),
        }
    }

    pub fn capacity(&self) -> usize {
        self.capacity
    }

    pub fn len(&self) -> usize {
        self.samples.len()
    }

    pub fn is_empty(&self) -> bool {
        self.samples.is_empty()
    }

    pub fn push_slice(&mut self, input: &[i16]) {
        if input.is_empty() {
            return;
        }
        if input.len() >= self.capacity {
            self.samples.clear();
            self.samples
                .extend_from_slice(&input[input.len() - self.capacity..]);
            return;
        }
        let overflow = (self.samples.len() + input.len()).saturating_sub(self.capacity);
        if overflow > 0 {
            self.samples.drain(0..overflow);
        }
        self.samples.extend_from_slice(input);
    }

    pub fn snapshot(&self) -> Vec<i16> {
        self.samples.clone()
    }

    pub fn clear(&mut self) {
        self.samples.clear();
    }
}

#[cfg(test)]
mod tests {
    use super::SampleRing;

    #[test]
    fn keeps_the_newest_samples_up_to_capacity() {
        let mut ring = SampleRing::new(4);
        ring.push_slice(&[1, 2, 3]);
        assert_eq!(ring.len(), 3);
        ring.push_slice(&[4, 5]);
        assert_eq!(ring.snapshot(), vec![2, 3, 4, 5]);
        ring.push_slice(&[10, 11, 12, 13, 14]);
        assert_eq!(ring.snapshot(), vec![11, 12, 13, 14]);
    }

    #[test]
    fn clearing_and_empty_input_keep_state_consistent() {
        let mut ring = SampleRing::new(8);
        ring.push_slice(&[]);
        assert!(ring.is_empty());
        ring.push_slice(&[7, 8]);
        ring.clear();
        assert!(ring.is_empty());
        assert_eq!(ring.len(), 0);
    }
}
