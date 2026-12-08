use crate::{services::lolicode_relay, store::AppState};
use tauri::{AppHandle, Emitter, Manager, State};

use crate::services::lolicode_account::{LolicodeAccountState, LolicodeAccountStatus};
use crate::services::mobile_companion::MobileCompanionState;

#[tauri::command]
pub async fn lolicode_account_status(
    state: State<'_, LolicodeAccountState>,
    _app_state: State<'_, AppState>,
    app: AppHandle,
    refresh: Option<bool>,
) -> Result<LolicodeAccountStatus, String> {
    let companion = app.state::<MobileCompanionState>();
    let _transition = companion.lolicode_account_transition().await;
    let status = state.status(refresh.unwrap_or(false)).await;
    let id = status.account.as_ref().map(|a| a.id.clone());
    if id.is_none() {
        companion.sync_remote_assistance_account(&app, None).await;
    }
    companion.account_changed(&app, id.clone()).await;
    if id.is_some() {
        companion.sync_remote_assistance_account(&app, id).await;
    }
    // The shared relay query refreshes balance and models with one snapshot.
    // A relay outage must not turn a successful forum login into a failure.
    Ok(status)
}

#[tauri::command]
pub async fn lolicode_account_login(
    state: State<'_, LolicodeAccountState>,
    _app_state: State<'_, AppState>,
    app: AppHandle,
    identification: String,
    password: String,
) -> Result<LolicodeAccountStatus, String> {
    let companion = app.state::<MobileCompanionState>();
    let _transition = companion.lolicode_account_transition().await;
    companion.sync_remote_assistance_account(&app, None).await;
    companion.fence_account(&app).await;
    let status = match state.login(identification, password).await {
        Ok(status) => status,
        Err(error) => {
            // A rejected replacement does not sign the existing account out.
            let id = state.status(false).await.account.map(|account| account.id);
            companion.sync_remote_assistance_account(&app, id).await;
            return Err(error);
        }
    };
    let id = status.account.as_ref().map(|a| a.id.clone());
    companion.account_changed(&app, id.clone()).await;
    companion.sync_remote_assistance_account(&app, id).await;
    Ok(status)
}

#[tauri::command]
pub async fn lolicode_relay_status(
    state: State<'_, LolicodeAccountState>,
    app_state: State<'_, AppState>,
    app: AppHandle,
) -> Result<serde_json::Value, String> {
    let (snapshot, revision) = lolicode_relay::refresh(app_state.inner(), state.inner()).await?;
    emit_relay_catalog_revision(&app, revision);
    Ok(snapshot)
}

#[tauri::command]
pub async fn lolicode_relay_connect(
    state: State<'_, LolicodeAccountState>,
    app_state: State<'_, AppState>,
    app: AppHandle,
) -> Result<(), String> {
    let revision = lolicode_relay::sync_channel(app_state.inner(), state.inner()).await?;
    emit_relay_catalog_revision(&app, revision);
    Ok(())
}

fn emit_relay_catalog_revision(app: &AppHandle, revision: Option<u64>) {
    if let Some(revision) = revision {
        let _ = app.emit(
            "channel-center-updated",
            serde_json::json!({
                "revision": revision, "source": "lolicode-relay-refresh"
            }),
        );
    }
}

#[tauri::command]
pub async fn lolicode_account_logout(
    state: State<'_, LolicodeAccountState>,
    app: AppHandle,
) -> Result<LolicodeAccountStatus, String> {
    let companion = app.state::<MobileCompanionState>();
    let _transition = companion.lolicode_account_transition().await;
    companion.sync_remote_assistance_account(&app, None).await;
    companion.logout_account(&app).await;
    let status = state.logout().await;
    companion.fence_account(&app).await;
    Ok(status)
}
