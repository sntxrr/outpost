package com.tumbleweedlabs.outpost.tus

/**
 * Identifies which logical component/process owns a partitioned transfer record
 * store and durable staging directory (`app`, `share-extension`, `file-provider`).
 */
enum class TransferProcess(val wire: String) {
  APP("app"),
  SHARE_EXTENSION("share-extension"),
  FILE_PROVIDER("file-provider");

  val isExtension: Boolean
    get() = this != APP

  companion object {
    fun fromWire(value: String?): TransferProcess =
      entries.firstOrNull { it.wire == value } ?: APP
  }
}
