use crate::error::ApiError;

pub const MAX_U32: u32 = u32::MAX;
const STROKE_HEADER_LEN: usize = 19;
const POINT_BYTES: usize = 4;
const DELTA_EXP_MIN: i8 = -24;
const DELTA_EXP_MAX: i8 = 24;

/// Validates an action payload (without the leading kind byte).
pub fn validate_payload(kind: u8, payload: &[u8]) -> Result<(), ApiError> {
    match kind {
        0 => {
            if payload.len() < STROKE_HEADER_LEN {
                return Err(ApiError::bad_request(
                    "invalid_stroke",
                    "Stroke payload too short",
                ));
            }
            let base_width = f32::from_le_bytes([payload[4], payload[5], payload[6], payload[7]]);
            if !base_width.is_finite() || base_width <= 0.0 {
                return Err(ApiError::bad_request(
                    "invalid_stroke",
                    "Stroke base width must be finite and positive",
                ));
            }
            let x0 = f32::from_le_bytes([payload[10], payload[11], payload[12], payload[13]]);
            let y0 = f32::from_le_bytes([payload[14], payload[15], payload[16], payload[17]]);
            if !x0.is_finite() || !y0.is_finite() {
                return Err(ApiError::bad_request(
                    "invalid_stroke",
                    "Stroke origin must be finite",
                ));
            }
            let delta_exp = payload[18] as i8;
            if !(DELTA_EXP_MIN..=DELTA_EXP_MAX).contains(&delta_exp) {
                return Err(ApiError::bad_request(
                    "invalid_stroke",
                    "Stroke delta exponent must be between -24 and 24",
                ));
            }
            let point_count = u16::from_le_bytes([payload[8], payload[9]]) as usize;
            if point_count == 0 {
                return Err(ApiError::bad_request(
                    "invalid_stroke",
                    "Stroke must contain at least one point",
                ));
            }
            let expected = STROKE_HEADER_LEN
                .checked_add(POINT_BYTES.saturating_mul(point_count - 1))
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
            "Action kind must be a stroke (0) or erase (1)",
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
) -> Result<Vec<u8>, ApiError> {
    let revision = u32::try_from(revision)
        .map_err(|_| ApiError::internal("Action stream revision out of range"))?;
    let mut out =
        Vec::with_capacity(8 + records.iter().map(|(_, _, p)| 9 + p.len()).sum::<usize>());
    out.extend_from_slice(&revision.to_le_bytes());
    out.extend_from_slice(&truncate_to.to_le_bytes());
    for (seq, kind, payload) in records {
        let seq = u32::try_from(*seq)
            .map_err(|_| ApiError::internal("Action stream sequence out of range"))?;
        let len = u32::try_from(payload.len())
            .map_err(|_| ApiError::internal("Action payload too large"))?;
        out.extend_from_slice(&seq.to_le_bytes());
        out.push(*kind);
        out.extend_from_slice(&len.to_le_bytes());
        out.extend_from_slice(payload);
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn stroke_payload(x: f32, y: f32, width: f32) -> Vec<u8> {
        let mut p = vec![10, 20, 30, 255];
        p.extend_from_slice(&width.to_le_bytes());
        p.extend_from_slice(&1u16.to_le_bytes());
        p.extend_from_slice(&x.to_le_bytes());
        p.extend_from_slice(&y.to_le_bytes());
        p.push((-2i8) as u8);
        p
    }

    #[test]
    fn rejects_invalid_stroke_semantics() {
        for (x, y) in [
            (f32::NAN, 0.0),
            (f32::INFINITY, 0.0),
            (0.0, f32::NEG_INFINITY),
        ] {
            let err = validate_payload(0, &stroke_payload(x, y, 2.5)).unwrap_err();
            assert_eq!(err.error, "invalid_stroke");
        }
        assert_eq!(
            validate_payload(0, &stroke_payload(0.0, 0.0, 0.0))
                .unwrap_err()
                .error,
            "invalid_stroke"
        );
        assert_eq!(
            validate_payload(0, &stroke_payload(0.0, 0.0, f32::NAN))
                .unwrap_err()
                .error,
            "invalid_stroke"
        );
        let mut bad_exp = stroke_payload(1.5, -2.5, 2.5);
        bad_exp[18] = 25;
        assert_eq!(
            validate_payload(0, &bad_exp).unwrap_err().error,
            "invalid_stroke"
        );
    }

    #[test]
    fn accepts_extreme_f32_widths_and_rejects_removed_kinds() {
        for width in [1e-12f32, 1e-4, 1.0, 1e12] {
            validate_payload(0, &stroke_payload(1.5, -2.5, width)).unwrap();
        }
        assert_eq!(
            validate_payload(2, &stroke_payload(0.0, 0.0, 1.0))
                .unwrap_err()
                .error,
            "invalid_action_kind"
        );
        assert_eq!(
            validate_payload(3, &stroke_payload(0.0, 0.0, 1.0))
                .unwrap_err()
                .error,
            "invalid_action_kind"
        );
    }
}
