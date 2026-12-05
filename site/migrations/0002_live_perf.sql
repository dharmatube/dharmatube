-- DharmaTube D1 schema: live streams and the index behind /live.

-- live | upcoming | archive | none (pipeline/export_d1.py live_status(); finished streams = archive)
ALTER TABLE videos ADD COLUMN live_status TEXT NOT NULL DEFAULT 'none';
ALTER TABLE videos ADD COLUMN scheduled_start TEXT;   -- liveStreamingDetails.scheduledStartTime (UTC ISO)
ALTER TABLE videos ADD COLUMN actual_start TEXT;      -- liveStreamingDetails.actualStartTime

-- /live and the home page's Live section: live now, upcoming by start time, recent stream archives
CREATE INDEX IF NOT EXISTS idx_videos_live ON videos(live_status, published_at DESC);
