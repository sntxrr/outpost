package embeddings

import "time"

// CurrentClientForTest exposes the active live Client for integration tests
// verifying mode-aware timeout wiring across built-in and external modes.
func (s *Service) CurrentClientForTest() (*Client, error) {
	return s.currentClientForSnapshot(s.snapshot())
}

// InteractiveTimeoutForTest exposes the client's interactive timeout for tests.
func (c *Client) InteractiveTimeoutForTest() time.Duration { return c.interactiveTimeout }

// ProbeTimeoutForTest exposes the client's probe timeout for tests.
func (c *Client) ProbeTimeoutForTest() time.Duration { return c.probeTimeout }

// BatchTimeoutForTest exposes the client's batch timeout for tests.
func (c *Client) BatchTimeoutForTest() time.Duration { return c.batchTimeout }
