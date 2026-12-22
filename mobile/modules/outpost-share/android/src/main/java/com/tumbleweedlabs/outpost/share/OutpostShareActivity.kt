package com.tumbleweedlabs.outpost.share

import android.content.Intent
import android.content.res.Configuration
import android.graphics.Color
import android.graphics.Typeface
import android.graphics.drawable.GradientDrawable
import android.net.Uri
import android.os.Bundle
import android.text.InputType
import android.text.TextUtils
import android.util.TypedValue
import android.view.Gravity
import android.view.View
import android.view.ViewGroup
import android.widget.Button
import android.widget.EditText
import android.widget.FrameLayout
import android.widget.LinearLayout
import android.widget.ProgressBar
import android.widget.ScrollView
import android.widget.TextView
import android.widget.Toast
import androidx.fragment.app.FragmentActivity
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

/**
 * Pure-Kotlin Android Share Intent Activity (`ACTION_SEND` / `ACTION_SEND_MULTIPLE`).
 *
 * Zero React Native, zero Hermes, zero ExpoModulesCore, zero app SQLite access, and
 * strictly durable `<noBackupFilesDir>/outpost-handoff/` staging (`ADR-0035` / `ADR-0036`).
 */
class OutpostShareActivity : FragmentActivity() {
  private enum class SheetPage {
    DESTINATIONS,
    DRIVE_PICKER,
    SCRATCHPAD,
    NEW_NOTE,
    QUICK_TASK
  }

  private data class Palette(
    val surface: Int,
    val card: Int,
    val border: Int,
    val textPrimary: Int,
    val textSecondary: Int,
    val accent: Int,
    val accentText: Int,
    val errorBg: Int,
    val errorText: Int,
    val successText: Int
  )

  private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)

  private lateinit var coordinator: ShareActivityCoordinator
  private lateinit var contentSource: ShareContentSource
  private lateinit var palette: Palette
  private lateinit var sheetContent: LinearLayout
  private lateinit var headerTitle: TextView
  private lateinit var headerBackButton: TextView

  private var signedOutPrompt: ShareSignedOutPrompt? = null
  private var session: ShareSession? = null
  private var currentPage: SheetPage = SheetPage.DESTINATIONS
  private var isSubmitting: Boolean = false
  private var statusMessage: String? = null
  private var errorMessage: String? = null

  // Inline composer draft state preserved across re-renders & config changes
  private var scratchpadDraft: String = ""
  private var noteTitleDraft: String = ""
  private var noteContentDraft: String = ""
  private var taskTitleDraft: String = ""
  private var taskDescriptionDraft: String = ""

  override fun onCreate(savedInstanceState: Bundle?) {
    super.onCreate(savedInstanceState)

    palette = resolvePalette()
    contentSource = AndroidContentResolverShareSource(applicationContext)
    coordinator = ShareActivityCoordinator.fromContext(
      context = applicationContext,
      biometricAuthenticator = AndroidBiometricAuthenticator(this)
    )

    buildRootLayout()
    loadIncomingIntent(intent)
  }

  override fun onNewIntent(intent: Intent) {
    super.onNewIntent(intent)
    setIntent(intent)
    loadIncomingIntent(intent)
  }

  override fun onConfigurationChanged(newConfig: Configuration) {
    super.onConfigurationChanged(newConfig)
    val nextPalette = resolvePalette()
    if (nextPalette != palette) {
      palette = nextPalette
      buildRootLayout()
      render()
    }
  }

  override fun onDestroy() {
    scope.cancel()
    super.onDestroy()
  }

  private fun loadIncomingIntent(incoming: Intent?) {
    val parsedInput = ShareIntentParser.parse(incoming, contentSource)
    currentPage = SheetPage.DESTINATIONS
    errorMessage = null
    statusMessage = null
    isSubmitting = false

    when (val state = coordinator.prepareSession(parsedInput)) {
      is ShareSessionState.SignedOut -> {
        signedOutPrompt = state.prompt
        session = null
      }
      is ShareSessionState.Ready -> {
        signedOutPrompt = null
        session = state.session
        scratchpadDraft = state.session.input.defaultTextBody
        noteTitleDraft = state.session.input.defaultTitle
        noteContentDraft = state.session.input.defaultTextBody
        taskTitleDraft = state.session.input.defaultTitle
        taskDescriptionDraft = state.session.input.urls.firstOrNull().orEmpty()
      }
    }
    render()
  }

  private fun buildRootLayout() {
    val root = FrameLayout(this).apply {
      layoutParams = ViewGroup.LayoutParams(
        ViewGroup.LayoutParams.MATCH_PARENT,
        ViewGroup.LayoutParams.MATCH_PARENT
      )
      setOnClickListener {
        if (!isSubmitting) finish()
      }
    }

    val isWide = resources.configuration.smallestScreenWidthDp >= 600
    val sheetCard = LinearLayout(this).apply {
      orientation = LinearLayout.VERTICAL
      background = roundedRect(
        fill = palette.surface,
        stroke = palette.border,
        radiusDp = if (isWide) 20f else 24f,
        topOnly = !isWide
      )
      isClickable = true
      isFocusable = true
      val params = FrameLayout.LayoutParams(
        if (isWide) dp(520) else ViewGroup.LayoutParams.MATCH_PARENT,
        ViewGroup.LayoutParams.WRAP_CONTENT
      ).apply {
        gravity = if (isWide) Gravity.CENTER else Gravity.BOTTOM
        if (isWide) {
          setMargins(dp(24), dp(24), dp(24), dp(24))
        }
      }
      layoutParams = params
      setPadding(dp(20), dp(16), dp(20), dp(24))
    }

    val headerRow = LinearLayout(this).apply {
      orientation = LinearLayout.HORIZONTAL
      gravity = Gravity.CENTER_VERTICAL
      layoutParams = LinearLayout.LayoutParams(
        ViewGroup.LayoutParams.MATCH_PARENT,
        ViewGroup.LayoutParams.WRAP_CONTENT
      ).apply { bottomMargin = dp(12) }
    }

    headerBackButton = TextView(this).apply {
      text = "Cancel"
      setTextColor(palette.accent)
      setTextSize(TypedValue.COMPLEX_UNIT_SP, 15f)
      setPadding(dp(4), dp(6), dp(12), dp(6))
      setOnClickListener {
        if (isSubmitting) return@setOnClickListener
        if (currentPage == SheetPage.DESTINATIONS) {
          finish()
        } else {
          errorMessage = null
          currentPage = SheetPage.DESTINATIONS
          render()
        }
      }
    }

    headerTitle = TextView(this).apply {
      text = "Outpost"
      setTextColor(palette.textPrimary)
      setTextSize(TypedValue.COMPLEX_UNIT_SP, 18f)
      setTypeface(null, Typeface.BOLD)
      gravity = Gravity.CENTER
      layoutParams = LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f)
    }

    val spacer = View(this).apply {
      layoutParams = LinearLayout.LayoutParams(dp(56), dp(1))
    }

    headerRow.addView(headerBackButton)
    headerRow.addView(headerTitle)
    headerRow.addView(spacer)
    sheetCard.addView(headerRow)

    val scroll = ScrollView(this).apply {
      layoutParams = LinearLayout.LayoutParams(
        ViewGroup.LayoutParams.MATCH_PARENT,
        ViewGroup.LayoutParams.WRAP_CONTENT
      )
      isFillViewport = true
    }

    sheetContent = LinearLayout(this).apply {
      orientation = LinearLayout.VERTICAL
      layoutParams = ViewGroup.LayoutParams(
        ViewGroup.LayoutParams.MATCH_PARENT,
        ViewGroup.LayoutParams.WRAP_CONTENT
      )
    }
    scroll.addView(sheetContent)
    sheetCard.addView(scroll)
    root.addView(sheetCard)
    setContentView(root)
  }

  private fun render() {
    sheetContent.removeAllViews()

    headerBackButton.text = if (currentPage == SheetPage.DESTINATIONS) "Cancel" else "Back"
    headerTitle.text = when (currentPage) {
      SheetPage.DESTINATIONS -> "Outpost"
      SheetPage.DRIVE_PICKER -> "Upload to Drive"
      SheetPage.SCRATCHPAD -> "Scratchpad"
      SheetPage.NEW_NOTE -> "New Note"
      SheetPage.QUICK_TASK -> "Quick-add Task"
    }

    val prompt = signedOutPrompt
    if (prompt != null) {
      renderSignedOut(prompt)
      return
    }

    val confirmed = statusMessage
    if (confirmed != null) {
      renderStatusConfirmation(confirmed)
      return
    }

    val activeSession = session
    if (activeSession == null) {
      sheetContent.addView(secondaryTextView("Nothing to share."))
      return
    }

    errorMessage?.let { err ->
      sheetContent.addView(errorBannerView(err))
    }

    when (currentPage) {
      SheetPage.DESTINATIONS -> renderDestinations(activeSession)
      SheetPage.DRIVE_PICKER -> renderDrivePicker(activeSession)
      SheetPage.SCRATCHPAD -> renderScratchpadComposer(activeSession)
      SheetPage.NEW_NOTE -> renderNewNoteComposer(activeSession)
      SheetPage.QUICK_TASK -> renderQuickTaskComposer(activeSession)
    }
  }

  private fun renderSignedOut(prompt: ShareSignedOutPrompt) {
    val container = LinearLayout(this).apply {
      orientation = LinearLayout.VERTICAL
      gravity = Gravity.CENTER_HORIZONTAL
      setPadding(dp(8), dp(20), dp(8), dp(12))
    }
    container.addView(
      TextView(this).apply {
        text = prompt.message
        setTextColor(palette.textPrimary)
        setTextSize(TypedValue.COMPLEX_UNIT_SP, 16f)
        setTypeface(null, Typeface.BOLD)
        gravity = Gravity.CENTER
        layoutParams = LinearLayout.LayoutParams(
          ViewGroup.LayoutParams.MATCH_PARENT,
          ViewGroup.LayoutParams.WRAP_CONTENT
        ).apply { bottomMargin = dp(16) }
      }
    )
    container.addView(
      primaryButton(prompt.actionTitle) {
        openMainAppAndFinish(prompt.openAppUri)
      }
    )
    sheetContent.addView(container)
  }

  private fun renderStatusConfirmation(message: String) {
    val container = LinearLayout(this).apply {
      orientation = LinearLayout.VERTICAL
      gravity = Gravity.CENTER_HORIZONTAL
      setPadding(dp(8), dp(24), dp(8), dp(20))
    }
    container.addView(
      TextView(this).apply {
        text = message
        setTextColor(palette.successText)
        setTextSize(TypedValue.COMPLEX_UNIT_SP, 16f)
        setTypeface(null, Typeface.BOLD)
        gravity = Gravity.CENTER
      }
    )
    sheetContent.addView(container)
  }

  private fun renderDestinations(activeSession: ShareSession) {
    if (activeSession.destinations.isEmpty()) {
      sheetContent.addView(secondaryTextView("This shared item type is not supported."))
      return
    }

    for (destination in activeSession.destinations) {
      val row = LinearLayout(this).apply {
        orientation = LinearLayout.VERTICAL
        background = roundedRect(fill = palette.card, stroke = palette.border, radiusDp = 12f)
        setPadding(dp(16), dp(14), dp(16), dp(14))
        isEnabled = !isSubmitting
        layoutParams = LinearLayout.LayoutParams(
          ViewGroup.LayoutParams.MATCH_PARENT,
          ViewGroup.LayoutParams.WRAP_CONTENT
        ).apply { bottomMargin = dp(8) }
        setOnClickListener {
          if (!isSubmitting) handleDestinationClick(activeSession, destination)
        }
      }

      row.addView(
        TextView(this).apply {
          text = destination.title
          setTextColor(if (destination.promoted) palette.accent else palette.textPrimary)
          setTextSize(TypedValue.COMPLEX_UNIT_SP, 16f)
          setTypeface(null, if (destination.promoted) Typeface.BOLD else Typeface.NORMAL)
        }
      )

      destination.subtitle?.takeIf { it.isNotBlank() }?.let { sub ->
        row.addView(
          TextView(this).apply {
            text = sub
            setTextColor(palette.textSecondary)
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 13f)
            maxLines = 1
            ellipsize = TextUtils.TruncateAt.END
          }
        )
      }

      sheetContent.addView(row)
    }

    if (isSubmitting) {
      sheetContent.addView(loadingIndicator())
    }
  }

  private fun renderDrivePicker(activeSession: ShareSession) {
    val pickerState = activeSession.driveFolderPicker.state
    if (pickerState.requiresUnlockToBrowseFolders) {
      sheetContent.addView(
        primaryButton(pickerState.primaryActionTitle, enabled = !isSubmitting) {
          runAction { coordinator.uploadToDrive(activeSession) }
        }
      )
      sheetContent.addView(
        secondaryButton("Unlock to choose folder", enabled = !isSubmitting) {
          errorMessage = null
          activeSession.driveFolderPicker.unlock { unlocked ->
            if (!unlocked) {
              errorMessage = "Could not unlock. You can still save to Drive (root)."
            }
            render()
          }
        }
      )
      sheetContent.addView(
        secondaryTextView(
          "App Lock hides your Drive folder names until you unlock with biometrics or device lock."
        )
      )
    } else {
      sheetContent.addView(sectionHeader("Destination Folder"))
      sheetContent.addView(
        folderRow(
          title = DriveFolderPickerState.ROOT_DISPLAY_NAME,
          subtitle = null,
          selected = pickerState.selectedFolderId == null
        ) {
          activeSession.driveFolderPicker.selectFolder(null)
          render()
        }
      )
      for (folder in pickerState.visibleFolders) {
        val subtitle = folder.path?.takeIf { it.isNotBlank() && it != folder.name }
        sheetContent.addView(
          folderRow(
            title = folder.name,
            subtitle = subtitle,
            selected = pickerState.selectedFolderId == folder.id
          ) {
            activeSession.driveFolderPicker.selectFolder(folder.id)
            render()
          }
        )
      }

      val uploadButton = primaryButton(pickerState.primaryActionTitle, enabled = !isSubmitting) {
        runAction { coordinator.uploadToDrive(activeSession) }
      }
      (uploadButton.layoutParams as LinearLayout.LayoutParams).topMargin = dp(8)
      sheetContent.addView(uploadButton)
    }

    if (isSubmitting) {
      sheetContent.addView(loadingIndicator())
    }
  }

  private fun renderScratchpadComposer(activeSession: ShareSession) {
    sheetContent.addView(sectionHeader("Append to Scratchpad"))
    val inputField = styledEditText(
      initial = scratchpadDraft,
      hint = "Markdown or text to append",
      multiline = true
    )
    sheetContent.addView(inputField)
    sheetContent.addView(
      primaryButton("Append to Scratchpad", enabled = !isSubmitting) {
        scratchpadDraft = inputField.text.toString()
        runAction { coordinator.appendToScratchpad(activeSession, scratchpadDraft) }
      }
    )
    if (isSubmitting) {
      sheetContent.addView(loadingIndicator())
    }
  }

  private fun renderNewNoteComposer(activeSession: ShareSession) {
    sheetContent.addView(sectionHeader("Title"))
    val titleField = styledEditText(
      initial = noteTitleDraft,
      hint = "Note title",
      multiline = false
    )
    sheetContent.addView(titleField)

    sheetContent.addView(sectionHeader("Content"))
    val bodyField = styledEditText(
      initial = noteContentDraft,
      hint = "Note content",
      multiline = true
    )
    sheetContent.addView(bodyField)

    sheetContent.addView(
      primaryButton("Save Note", enabled = !isSubmitting) {
        noteTitleDraft = titleField.text.toString()
        noteContentDraft = bodyField.text.toString()
        runAction { coordinator.createNewNote(activeSession, noteTitleDraft, noteContentDraft) }
      }
    )
    if (isSubmitting) {
      sheetContent.addView(loadingIndicator())
    }
  }

  private fun renderQuickTaskComposer(activeSession: ShareSession) {
    sheetContent.addView(sectionHeader("Task (Inbox)"))
    val titleField = styledEditText(
      initial = taskTitleDraft,
      hint = "Task title",
      multiline = false
    )
    sheetContent.addView(titleField)

    sheetContent.addView(sectionHeader("Notes"))
    val descField = styledEditText(
      initial = taskDescriptionDraft,
      hint = "Optional notes or link",
      multiline = true
    )
    sheetContent.addView(descField)

    sheetContent.addView(
      primaryButton("Add Task", enabled = !isSubmitting) {
        taskTitleDraft = titleField.text.toString()
        taskDescriptionDraft = descField.text.toString()
        runAction { coordinator.createQuickTask(activeSession, taskTitleDraft, taskDescriptionDraft) }
      }
    )
    if (isSubmitting) {
      sheetContent.addView(loadingIndicator())
    }
  }

  private fun handleDestinationClick(activeSession: ShareSession, destination: ShareDestination) {
    errorMessage = null
    when (destination.kind) {
      ShareHandoffKind.OPEN_WORKSPACE_URL -> runAction {
        coordinator.handoffOpenWorkspaceUrl(activeSession)
      }
      ShareHandoffKind.WEBCAL_SUBSCRIBE -> runAction {
        coordinator.handoffWebcalSubscribe(activeSession)
      }
      ShareHandoffKind.IMPORT_ICS -> runAction {
        coordinator.handoffImportIcs(activeSession)
      }
      ShareHandoffKind.IMPORT_VCF -> runAction {
        coordinator.handoffImportVcf(activeSession)
      }
      ShareHandoffKind.MAIL_COMPOSE -> runAction {
        coordinator.handoffToMailCompose(activeSession)
      }
      ShareHandoffKind.DRIVE_UPLOAD -> {
        currentPage = SheetPage.DRIVE_PICKER
        render()
      }
      ShareHandoffKind.SCRATCHPAD_APPEND -> {
        currentPage = SheetPage.SCRATCHPAD
        render()
      }
      ShareHandoffKind.NEW_NOTE -> {
        currentPage = SheetPage.NEW_NOTE
        render()
      }
      ShareHandoffKind.QUICK_TASK -> {
        currentPage = SheetPage.QUICK_TASK
        render()
      }
    }
  }

  private fun runAction(work: suspend () -> ShareActionOutcome) {
    if (isSubmitting) return
    isSubmitting = true
    errorMessage = null
    render()

    scope.launch {
      try {
        val outcome = withContext(Dispatchers.IO) { work() }
        isSubmitting = false
        when (outcome) {
          is ShareActionOutcome.DismissImmediately -> {
            Toast.makeText(applicationContext, outcome.message, Toast.LENGTH_SHORT).show()
            finish()
          }
          is ShareActionOutcome.OpenMainApp -> {
            openMainAppAndFinish(outcome.uri)
          }
          is ShareActionOutcome.CompletedOnline -> {
            statusMessage = outcome.message
            render()
            delay(900)
            finish()
          }
          is ShareActionOutcome.SavedOffline -> {
            statusMessage = outcome.message
            render()
            delay(1100)
            finish()
          }
        }
      } catch (t: Throwable) {
        isSubmitting = false
        errorMessage = t.message ?: "Could not complete share action."
        render()
      }
    }
  }

  private fun openMainAppAndFinish(uriString: String) {
    val wakeIntent = Intent(Intent.ACTION_VIEW, Uri.parse(uriString)).apply {
      setPackage(packageName)
      addFlags(
        Intent.FLAG_ACTIVITY_NEW_TASK or
          Intent.FLAG_ACTIVITY_CLEAR_TOP or
          Intent.FLAG_ACTIVITY_SINGLE_TOP
      )
    }
    try {
      startActivity(wakeIntent)
    } catch (_: Throwable) {
      packageManager.getLaunchIntentForPackage(packageName)?.let { fallback ->
        fallback.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP)
        startActivity(fallback)
      }
    }
    finish()
  }

  // MARK: - Lightweight Native View Helpers

  private fun folderRow(
    title: String,
    subtitle: String?,
    selected: Boolean,
    onClick: () -> Unit
  ): View {
    val row = LinearLayout(this).apply {
      orientation = LinearLayout.HORIZONTAL
      gravity = Gravity.CENTER_VERTICAL
      background = roundedRect(
        fill = palette.card,
        stroke = if (selected) palette.accent else palette.border,
        radiusDp = 12f
      )
      setPadding(dp(14), dp(12), dp(14), dp(12))
      layoutParams = LinearLayout.LayoutParams(
        ViewGroup.LayoutParams.MATCH_PARENT,
        ViewGroup.LayoutParams.WRAP_CONTENT
      ).apply { bottomMargin = dp(8) }
      setOnClickListener {
        if (!isSubmitting) onClick()
      }
    }
    val textCol = LinearLayout(this).apply {
      orientation = LinearLayout.VERTICAL
      layoutParams = LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f)
    }
    textCol.addView(
      TextView(this).apply {
        text = title
        setTextColor(palette.textPrimary)
        setTextSize(TypedValue.COMPLEX_UNIT_SP, 15f)
        setTypeface(null, if (selected) Typeface.BOLD else Typeface.NORMAL)
      }
    )
    if (!subtitle.isNullOrBlank()) {
      textCol.addView(
        TextView(this).apply {
          text = subtitle
          setTextColor(palette.textSecondary)
          setTextSize(TypedValue.COMPLEX_UNIT_SP, 12f)
          maxLines = 1
          ellipsize = TextUtils.TruncateAt.END
        }
      )
    }
    row.addView(textCol)
    if (selected) {
      row.addView(
        TextView(this).apply {
          text = "✓"
          setTextColor(palette.accent)
          setTextSize(TypedValue.COMPLEX_UNIT_SP, 16f)
          setTypeface(null, Typeface.BOLD)
        }
      )
    }
    return row
  }

  private fun styledEditText(initial: String, hint: String, multiline: Boolean): EditText {
    return EditText(this).apply {
      setText(initial)
      this.hint = hint
      setTextColor(palette.textPrimary)
      setHintTextColor(palette.textSecondary)
      setTextSize(TypedValue.COMPLEX_UNIT_SP, 15f)
      background = roundedRect(fill = palette.card, stroke = palette.border, radiusDp = 12f)
      setPadding(dp(14), dp(12), dp(14), dp(12))
      if (multiline) {
        inputType = InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_FLAG_MULTI_LINE or InputType.TYPE_TEXT_FLAG_CAP_SENTENCES
        minLines = 4
        gravity = Gravity.TOP or Gravity.START
      } else {
        inputType = InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_FLAG_CAP_SENTENCES
        isSingleLine = true
      }
      layoutParams = LinearLayout.LayoutParams(
        ViewGroup.LayoutParams.MATCH_PARENT,
        ViewGroup.LayoutParams.WRAP_CONTENT
      ).apply { bottomMargin = dp(12) }
    }
  }

  private fun primaryButton(
    label: String,
    enabled: Boolean = true,
    onClick: () -> Unit
  ): Button {
    return Button(this).apply {
      text = label
      isAllCaps = false
      isEnabled = enabled
      setTextColor(palette.accentText)
      setTextSize(TypedValue.COMPLEX_UNIT_SP, 15f)
      setTypeface(null, Typeface.BOLD)
      background = roundedRect(fill = palette.accent, stroke = palette.accent, radiusDp = 12f)
      setPadding(dp(16), dp(12), dp(16), dp(12))
      layoutParams = LinearLayout.LayoutParams(
        ViewGroup.LayoutParams.MATCH_PARENT,
        ViewGroup.LayoutParams.WRAP_CONTENT
      ).apply { bottomMargin = dp(8) }
      setOnClickListener { onClick() }
    }
  }

  private fun secondaryButton(
    label: String,
    enabled: Boolean = true,
    onClick: () -> Unit
  ): Button {
    return Button(this).apply {
      text = label
      isAllCaps = false
      isEnabled = enabled
      setTextColor(palette.accent)
      setTextSize(TypedValue.COMPLEX_UNIT_SP, 15f)
      background = roundedRect(fill = palette.card, stroke = palette.border, radiusDp = 12f)
      setPadding(dp(16), dp(12), dp(16), dp(12))
      layoutParams = LinearLayout.LayoutParams(
        ViewGroup.LayoutParams.MATCH_PARENT,
        ViewGroup.LayoutParams.WRAP_CONTENT
      ).apply { bottomMargin = dp(8) }
      setOnClickListener { onClick() }
    }
  }

  private fun sectionHeader(title: String): TextView {
    return TextView(this).apply {
      text = title
      setTextColor(palette.textSecondary)
      setTextSize(TypedValue.COMPLEX_UNIT_SP, 13f)
      setTypeface(null, Typeface.BOLD)
      layoutParams = LinearLayout.LayoutParams(
        ViewGroup.LayoutParams.MATCH_PARENT,
        ViewGroup.LayoutParams.WRAP_CONTENT
      ).apply {
        topMargin = dp(4)
        bottomMargin = dp(6)
      }
    }
  }

  private fun secondaryTextView(text: String): TextView {
    return TextView(this).apply {
      this.text = text
      setTextColor(palette.textSecondary)
      setTextSize(TypedValue.COMPLEX_UNIT_SP, 13f)
      layoutParams = LinearLayout.LayoutParams(
        ViewGroup.LayoutParams.MATCH_PARENT,
        ViewGroup.LayoutParams.WRAP_CONTENT
      ).apply {
        topMargin = dp(4)
        bottomMargin = dp(8)
      }
    }
  }

  private fun errorBannerView(message: String): TextView {
    return TextView(this).apply {
      text = message
      setTextColor(palette.errorText)
      setTextSize(TypedValue.COMPLEX_UNIT_SP, 13f)
      background = roundedRect(fill = palette.errorBg, stroke = palette.errorBg, radiusDp = 10f)
      setPadding(dp(12), dp(10), dp(12), dp(10))
      layoutParams = LinearLayout.LayoutParams(
        ViewGroup.LayoutParams.MATCH_PARENT,
        ViewGroup.LayoutParams.WRAP_CONTENT
      ).apply { bottomMargin = dp(10) }
    }
  }

  private fun loadingIndicator(): View {
    return ProgressBar(this).apply {
      layoutParams = LinearLayout.LayoutParams(
        ViewGroup.LayoutParams.WRAP_CONTENT,
        ViewGroup.LayoutParams.WRAP_CONTENT
      ).apply {
        gravity = Gravity.CENTER_HORIZONTAL
        topMargin = dp(8)
      }
    }
  }

  private fun roundedRect(
    fill: Int,
    stroke: Int,
    radiusDp: Float,
    topOnly: Boolean = false
  ): GradientDrawable {
    val radiusPx = dpFloat(radiusDp)
    return GradientDrawable().apply {
      setColor(fill)
      setStroke(dp(1), stroke)
      if (topOnly) {
        cornerRadii = floatArrayOf(radiusPx, radiusPx, radiusPx, radiusPx, 0f, 0f, 0f, 0f)
      } else {
        cornerRadius = radiusPx
      }
    }
  }

  private fun resolvePalette(): Palette {
    val nightMode = resources.configuration.uiMode and Configuration.UI_MODE_NIGHT_MASK
    val isDark = nightMode == Configuration.UI_MODE_NIGHT_YES
    return if (isDark) {
      Palette(
        surface = Color.parseColor("#18181B"),
        card = Color.parseColor("#27272A"),
        border = Color.parseColor("#3F3F46"),
        textPrimary = Color.parseColor("#FAFAFA"),
        textSecondary = Color.parseColor("#A1A1AA"),
        accent = Color.parseColor("#3B82F6"),
        accentText = Color.WHITE,
        errorBg = Color.parseColor("#451A1A"),
        errorText = Color.parseColor("#FCA5A5"),
        successText = Color.parseColor("#4ADE80")
      )
    } else {
      Palette(
        surface = Color.parseColor("#FFFFFF"),
        card = Color.parseColor("#F4F4F5"),
        border = Color.parseColor("#E4E4E7"),
        textPrimary = Color.parseColor("#09090B"),
        textSecondary = Color.parseColor("#52525B"),
        accent = Color.parseColor("#2563EB"),
        accentText = Color.WHITE,
        errorBg = Color.parseColor("#FEE2E2"),
        errorText = Color.parseColor("#991B1B"),
        successText = Color.parseColor("#15803D")
      )
    }
  }

  private fun dp(value: Int): Int = (value * resources.displayMetrics.density).toInt()
  private fun dpFloat(value: Float): Float = value * resources.displayMetrics.density
}
