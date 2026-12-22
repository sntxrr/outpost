package com.tumbleweedlabs.outpost.share

import android.os.Build
import androidx.biometric.BiometricManager
import androidx.biometric.BiometricPrompt
import androidx.core.content.ContextCompat
import androidx.fragment.app.FragmentActivity
import com.tumbleweedlabs.outpost.authstore.SharedDriveFolderEntry

interface ShareBiometricAuthenticator {
  fun authenticate(reason: String, onResult: (Boolean) -> Unit)
}

class UnavailableBiometricAuthenticator : ShareBiometricAuthenticator {
  override fun authenticate(reason: String, onResult: (Boolean) -> Unit) {
    onResult(false)
  }
}

/**
 * Real Android `BiometricPrompt` authenticator supporting biometrics with automatic
 * device PIN/pattern/password fallback (`DEVICE_CREDENTIAL`) inside `OutpostShareActivity`.
 */
class AndroidBiometricAuthenticator(
  private val activity: FragmentActivity
) : ShareBiometricAuthenticator {
  @Suppress("DEPRECATION")
  override fun authenticate(reason: String, onResult: (Boolean) -> Unit) {
    val executor = ContextCompat.getMainExecutor(activity)
    val biometricManager = BiometricManager.from(activity)
    val allowedAuthenticators = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
      BiometricManager.Authenticators.BIOMETRIC_STRONG or
        BiometricManager.Authenticators.BIOMETRIC_WEAK or
        BiometricManager.Authenticators.DEVICE_CREDENTIAL
    } else {
      BiometricManager.Authenticators.BIOMETRIC_WEAK or
        BiometricManager.Authenticators.DEVICE_CREDENTIAL
    }

    val canAuth = biometricManager.canAuthenticate(allowedAuthenticators)
    if (canAuth != BiometricManager.BIOMETRIC_SUCCESS) {
      onResult(false)
      return
    }

    val callback = object : BiometricPrompt.AuthenticationCallback() {
      override fun onAuthenticationSucceeded(result: BiometricPrompt.AuthenticationResult) {
        onResult(true)
      }

      override fun onAuthenticationError(errorCode: Int, errString: CharSequence) {
        onResult(false)
      }

      override fun onAuthenticationFailed() {
        // BiometricPrompt stays open for retry until user cancels or exhausts attempts.
      }
    }

    val prompt = BiometricPrompt(activity, executor, callback)
    val infoBuilder = BiometricPrompt.PromptInfo.Builder()
      .setTitle("Unlock Outpost")
      .setSubtitle(reason)

    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
      infoBuilder.setAllowedAuthenticators(allowedAuthenticators)
    } else {
      infoBuilder.setDeviceCredentialAllowed(true)
    }

    try {
      prompt.authenticate(infoBuilder.build())
    } catch (_: Throwable) {
      onResult(false)
    }
  }
}

data class DriveFolderPickerState(
  val appLockEnabled: Boolean,
  val isUnlocked: Boolean,
  val visibleFolders: List<SharedDriveFolderEntry>,
  val selectedFolderId: String?
) {
  val requiresUnlockToBrowseFolders: Boolean
    get() = appLockEnabled && !isUnlocked

  val primaryActionTitle: String
    get() = if (requiresUnlockToBrowseFolders) LOCKED_PRIMARY_ACTION_TITLE else UNLOCKED_PRIMARY_ACTION_TITLE

  val selectedFolderDisplayName: String
    get() {
      if (requiresUnlockToBrowseFolders || selectedFolderId == null) {
        return ROOT_DISPLAY_NAME
      }
      val match = visibleFolders.firstOrNull { it.id == selectedFolderId } ?: return ROOT_DISPLAY_NAME
      return match.path?.takeIf { it.isNotEmpty() } ?: match.name
    }

  companion object {
    const val LOCKED_PRIMARY_ACTION_TITLE = "Save to Drive (root)"
    const val UNLOCKED_PRIMARY_ACTION_TITLE = "Upload to Drive"
    const val ROOT_DISPLAY_NAME = "Drive (root)"
  }
}

/**
 * Guards cached Drive folder names behind Android biometric / device-credential unlock
 * whenever `App Lock` is enabled in shared metadata, offering a safe
 * `"Save to Drive (root)"` default before unlock (Spec #1231 / #1243).
 */
class ShareAppLockController(
  private val appLockEnabled: Boolean,
  private val cachedFolders: List<SharedDriveFolderEntry>,
  lastUsedFolderId: String?,
  private val authenticator: ShareBiometricAuthenticator = UnavailableBiometricAuthenticator()
) {
  private val lock = Any()
  private val validLastUsedFolderId: String? = lastUsedFolderId?.takeIf { id ->
    cachedFolders.any { it.id == id }
  }

  private var isUnlocked: Boolean = !appLockEnabled
  private var selectedFolderId: String? = if (appLockEnabled) null else validLastUsedFolderId

  val state: DriveFolderPickerState
    get() = synchronized(lock) {
      if (appLockEnabled && !isUnlocked) {
        DriveFolderPickerState(
          appLockEnabled = true,
          isUnlocked = false,
          visibleFolders = emptyList(),
          selectedFolderId = null
        )
      } else {
        DriveFolderPickerState(
          appLockEnabled = appLockEnabled,
          isUnlocked = true,
          visibleFolders = cachedFolders,
          selectedFolderId = selectedFolderId
        )
      }
    }

  fun selectFolder(id: String?) {
    synchronized(lock) {
      if (appLockEnabled && !isUnlocked) {
        selectedFolderId = null
        return
      }
      if (id == null) {
        selectedFolderId = null
        return
      }
      if (cachedFolders.any { it.id == id }) {
        selectedFolderId = id
      }
    }
  }

  fun unlock(onResult: (Boolean) -> Unit) {
    val alreadyUnlocked = synchronized(lock) { !appLockEnabled || isUnlocked }
    if (alreadyUnlocked) {
      onResult(true)
      return
    }
    authenticator.authenticate(UNLOCK_REASON) { succeeded ->
      if (succeeded) {
        synchronized(lock) {
          isUnlocked = true
          if (selectedFolderId == null) {
            selectedFolderId = validLastUsedFolderId
          }
        }
      }
      onResult(succeeded)
    }
  }

  companion object {
    const val UNLOCK_REASON = "Unlock Outpost to choose a Drive folder when sharing."
  }
}
