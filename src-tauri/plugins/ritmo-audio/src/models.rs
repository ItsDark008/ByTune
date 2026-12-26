use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LoadDeckArgs {
    pub deck: u8,
    pub url: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeckArgs {
    pub deck: u8,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SeekDeckArgs {
    pub deck: u8,
    pub position: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SetDeckVolumeArgs {
    pub deck: u8,
    pub volume: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SetDeckRateArgs {
    pub deck: u8,
    pub rate: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SetEqArgs {
    pub enabled: bool,
    pub gains: Vec<f64>,
    pub headroom_db: f64,
    pub auto_headroom: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SetHeadroomArgs {
    pub headroom_db: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NowPlayingMeta {
    pub title: String,
    pub artist: String,
    pub album: String,
    pub thumb: String,
    pub duration: f64,
    pub position: f64,
    pub rate: f64,
    pub playing: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SetNowPlayingArgs {
    pub meta: Option<NowPlayingMeta>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PreArmPayload {
    pub deck: u8,
    pub url: String,
    pub track_id: String,
    pub title: String,
    pub artist: String,
    pub album: String,
    pub thumb: String,
    pub duration: f64,
    pub lufs: Option<f64>,
    pub seek_sec: Option<f64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PreArmArgs {
    pub next: Option<PreArmPayload>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QueueWindowItem {
    pub id: String,
    pub title: String,
    pub artist: String,
    pub album: Option<String>,
    pub thumb: Option<String>,
    pub duration: f64,
    pub url: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SetQueueWindowArgs {
    pub items: Vec<QueueWindowItem>,
    pub current_index: usize,
}
