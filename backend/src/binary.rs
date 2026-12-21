use crate::error::ApiError;

pub const MAX_U32: u32 = u32::MAX;

/// Validates an action payload (without the leading kind byte).
pub fn validate_payload(kind: u8, payload: &[u8]) -> Result<(), ApiError> {
    match kind {
        0 => {
            if payload.len() < 18 {
                return Err(ApiError::bad_request(
                    "invalid_stroke",
                    "Stroke payload too short",
                ));
            }
            let point_count = u16::from_le_bytes([payload[7], payload[8]]) as usize;
            if point_count == 0 {
                return Err(ApiError::bad_request(
                    "invalid_stroke",
                    "Stroke must contain at least one point",
                ));
            }
            let expected = 18usize
                .checked_add(5usize.saturating_mul(point_count - 1))
                .ok_or_else(|| ApiError::bad_request("invalid_stroke", "Invalid point count"))?;
            if payload.len() != expected {
                return Err(ApiError::bad_request(
                    "invalid_stroke",
                    format!(
                        "Stroke payload length mismatch: expected {expected}, got {}",
                        payload.len()
                    ),
                ));
            }
            Ok(())
        }
        1 => {
            if payload.len() != 4 {
                return Err(ApiError::bad_request(
                    "invalid_erase",
                    "Erase payload must be exactly 4 bytes",
                ));
            }
            Ok(())
        }
        _ => Err(ApiError::bad_request(
            "invalid_action_kind",
            "Action kind must be 0 (stroke) or 1 (erase)",
        )),
    }
}

pub fn read_u32_le(bytes: &[u8]) -> u32 {
    u32::from_le_bytes([bytes[0], bytes[1], bytes[2], bytes[3]])
}

/// Builds an /actions binary response body.
/// Header: [revision: u32][truncate_to: u32]
/// Records: [seq: u32][kind: u8][payload_len: u32][payload...]
pub fn build_actions_stream(
    revision: i64,
    truncate_to: u32,
    records: &[(i64, u8, Vec<u8>)],
) -> Vec<u8> {
    let mut out =
        Vec::with_capacity(8 + records.iter().map(|(_, _, p)| 9 + p.len()).sum::<usize>());
    out.extend_from_slice(&(revision as u32).to_le_bytes());
    out.extend_from_slice(&truncate_to.to_le_bytes());
    for (seq, kind, payload) in records {
        out.extend_from_slice(&(*seq as u32).to_le_bytes());
        out.push(*kind);
        out.extend_from_slice(&(payload.len() as u32).to_le_bytes());
        out.extend_from_slice(payload);
    }
    out
}
