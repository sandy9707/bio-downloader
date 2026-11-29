//! Pure, unconnected MD5 preference candidates. Nothing here saves or applies settings.
//!
//! Callers must supply a projection obtained from the strict legacy parser. `SafeSettings`
//! has public fields: its type is not an unforgeable validation capability. This module
//! accepts no raw JSON and does not reinterpret missing, null, or invalid raw values.
use crate::SafeSettings;

/// In-memory target values supplied by the caller, not a fresh store read.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct CurrentPreferenceValues {
    pub verify_md5_default: bool,
    pub revision: u64,
}

/// A separate, explicit field choice; history-import confirmation does not imply it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct PreferenceChoices {
    pub adopt_verify_md5_default: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Md5Disposition {
    NotSelected,
    Missing,
    SelectedUnchanged,
    SelectedChange,
}

/// A finite candidate only, with no source object, original labels or storage request.
///
/// `None` means no patch, never a default false. An explicitly selected existing
/// value remains `Some(value)` even when unchanged. The revision is copied verbatim:
/// this is neither CAS, revision validation, authorization nor proof of migration.
/// Future application needs a separately confirmed bound plan and a fresh store CAS.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct PreferenceProposal {
    pub expected_revision: u64,
    pub verify_md5_default_patch: Option<bool>,
    pub disposition: Md5Disposition,
}

/// Propose only the opted-in MD5 field; do not change either input or any defaults.
pub fn propose_preferences(
    source: &SafeSettings,
    current: &CurrentPreferenceValues,
    choices: PreferenceChoices,
) -> PreferenceProposal {
    let (verify_md5_default_patch, disposition) = if !choices.adopt_verify_md5_default {
        (None, Md5Disposition::NotSelected)
    } else {
        match source.deep_integrity_check {
            None => (None, Md5Disposition::Missing),
            Some(value) => (
                Some(value),
                if value == current.verify_md5_default {
                    Md5Disposition::SelectedUnchanged
                } else {
                    Md5Disposition::SelectedChange
                },
            ),
        }
    };
    PreferenceProposal {
        expected_revision: current.revision,
        verify_md5_default_patch,
        disposition,
    }
}
