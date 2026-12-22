package com.tumbleweedlabs.outpost.authstore

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.io.ByteArrayInputStream
import java.io.File
import java.io.InputStream

private class FakeIntakeContentSource(
  private val streams: Map<String, ByteArray> = emptyMap(),
  private val mimeTypes: Map<String, String?> = emptyMap(),
  private val displayNames: Map<String, String?> = emptyMap()
) : IntakeContentSource {
  override fun openInputStream(uri: String): InputStream? {
    val bytes = streams[uri] ?: return null
    return ByteArrayInputStream(bytes)
  }

  override fun getMimeType(uri: String): String? = mimeTypes[uri]

  override fun getDisplayName(uri: String): String? = displayNames[uri]
}

class DurableIntakeCopierTest {
  @get:Rule
  val tempFolder = TemporaryFolder()

  @Test
  fun copiesIcsContentUriIntoDurableIntakeDirectoryUsingMimeType() {
    val intakeDir = File(tempFolder.root, "no_backup/outpost-intake")
    val icsBytes = "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nBEGIN:VEVENT\r\nUID:e1\r\nSUMMARY:Launch\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n".toByteArray()
    val uri = "content://com.android.providers.downloads.documents/document/42"
    val source = FakeIntakeContentSource(
      streams = mapOf(uri to icsBytes),
      mimeTypes = mapOf(uri to "text/calendar; charset=utf-8"),
      displayNames = mapOf(uri to "team-schedule.ics")
    )

    val copier = DurableIntakeCopier(intakeDir, source, idGenerator = { "intake_1" })
    val copied = copier.copyToDurableIntake(uri)

    assertEquals("intake_1", copied.id)
    assertEquals("ics", copied.kind)
    assertEquals("team-schedule.ics", copied.originalName)
    assertEquals("text/calendar", copied.mimeType)
    assertEquals(icsBytes.size.toLong(), copied.sizeBytes)

    val destFile = File(copied.filePath)
    assertTrue(destFile.exists())
    assertEquals(intakeDir.canonicalPath, destFile.parentFile?.canonicalPath)
    assertEquals(String(icsBytes), destFile.readText())
    assertTrue(copied.fileUri.startsWith("file://"))
    assertFalse(File(intakeDir, "intake_1.tmp").exists())
  }

  @Test
  fun classifiesVcfContentUriWithGenericMimeUsingDisplayNameAndContentSniffing() {
    val intakeDir = File(tempFolder.root, "no_backup/outpost-intake")
    val bom = byteArrayOf(0xEF.toByte(), 0xBB.toByte(), 0xBF.toByte())
    val vcfBody = "BEGIN:VCARD\r\nVERSION:3.0\r\nFN:Ada Lovelace\r\nEND:VCARD\r\n".toByteArray()
    val uri = "content://com.example.mail/attachment/99"
    val source = FakeIntakeContentSource(
      streams = mapOf(uri to (bom + vcfBody)),
      mimeTypes = mapOf(uri to "application/octet-stream"),
      displayNames = mapOf(uri to "../../evil/contacts.vcf")
    )

    val copier = DurableIntakeCopier(intakeDir, source, idGenerator = { "intake_vcf_1" })
    val copied = copier.copyToDurableIntake(uri)

    assertEquals("vcf", copied.kind)
    assertEquals("contacts.vcf", copied.originalName)
    assertEquals("text/vcard", copied.mimeType)
    assertTrue(File(copied.filePath).exists())
  }

  @Test
  fun sniffsContentHeaderWhenMimeAndDisplayNameAreAbsent() {
    val intakeDir = File(tempFolder.root, "no_backup/outpost-intake")
    val uri = "content://com.example.provider/item/7"
    val source = FakeIntakeContentSource(
      streams = mapOf(uri to "BEGIN:VCARD\nVERSION:4.0\nFN:Grace Hopper\nEND:VCARD".toByteArray()),
      mimeTypes = mapOf(uri to null),
      displayNames = mapOf(uri to null)
    )

    val copier = DurableIntakeCopier(intakeDir, source, idGenerator = { "intake_sniff" })
    val copied = copier.copyToDurableIntake(uri)

    assertEquals("vcf", copied.kind)
    assertEquals("contacts.vcf", copied.originalName)
    assertTrue(File(copied.filePath).exists())
  }

  @Test
  fun enforcesIcsByteLimitAndCleansUpTempFileOnFailure() {
    val intakeDir = File(tempFolder.root, "no_backup/outpost-intake")
    val uri = "content://com.example.provider/huge.ics"
    val payload = ("BEGIN:VCALENDAR\n" + "A".repeat(2048)).toByteArray()
    val source = FakeIntakeContentSource(
      streams = mapOf(uri to payload),
      mimeTypes = mapOf(uri to "text/calendar"),
      displayNames = mapOf(uri to "huge.ics")
    )

    val copier = DurableIntakeCopier(
      intakeDir,
      source,
      maxIcsBytes = 512,
      maxVcfBytes = 4096,
      idGenerator = { "intake_big" }
    )

    var threw = false
    try {
      copier.copyToDurableIntake(uri)
    } catch (e: IllegalArgumentException) {
      threw = true
      assertTrue(e.message!!.contains("5 MiB") || e.message!!.contains("exceeds"))
    }
    assertTrue("Expected oversized .ics file to throw", threw)
    assertEquals(0, intakeDir.listFiles()?.size ?: 0)
  }

  @Test
  fun rejectsUnsupportedFileTypesAndEmptyStreamsWithoutLeavingOrphanFiles() {
    val intakeDir = File(tempFolder.root, "no_backup/outpost-intake")
    val unsupportedUri = "content://com.example.provider/notes.txt"
    val emptyUri = "content://com.example.provider/empty.ics"
    val source = FakeIntakeContentSource(
      streams = mapOf(
        unsupportedUri to "hello world".toByteArray(),
        emptyUri to ByteArray(0)
      ),
      mimeTypes = mapOf(
        unsupportedUri to "text/plain",
        emptyUri to "text/calendar"
      ),
      displayNames = mapOf(
        unsupportedUri to "notes.txt",
        emptyUri to "empty.ics"
      )
    )

    val copier = DurableIntakeCopier(intakeDir, source, idGenerator = { "intake_bad" })

    var unsupportedThrew = false
    try {
      copier.copyToDurableIntake(unsupportedUri)
    } catch (_: IllegalArgumentException) {
      unsupportedThrew = true
    }
    assertTrue(unsupportedThrew)

    var emptyThrew = false
    try {
      copier.copyToDurableIntake(emptyUri)
    } catch (_: IllegalArgumentException) {
      emptyThrew = true
    }
    assertTrue(emptyThrew)
    assertEquals(0, intakeDir.listFiles()?.size ?: 0)
  }

  @Test
  fun clearIntakeDirRemovesAllCopiedFilesOnWipe() {
    val intakeDir = File(tempFolder.root, "no_backup/outpost-intake")
    val uri = "content://com.example.provider/event.ics"
    val source = FakeIntakeContentSource(
      streams = mapOf(uri to "BEGIN:VCALENDAR\nEND:VCALENDAR".toByteArray()),
      mimeTypes = mapOf(uri to "text/calendar"),
      displayNames = mapOf(uri to "event.ics")
    )

    val copier = DurableIntakeCopier(intakeDir, source, idGenerator = { "intake_wipe" })
    val copied = copier.copyToDurableIntake(uri)
    assertTrue(File(copied.filePath).exists())

    copier.clearIntakeDir()

    assertFalse(File(copied.filePath).exists())
    assertFalse(intakeDir.exists())
  }
}
