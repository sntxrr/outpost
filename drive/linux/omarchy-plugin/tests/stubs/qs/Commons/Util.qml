pragma Singleton
import QtQuick

QtObject {
  function readingKey(event: var): int { return event ? event.key : 0 }
}
