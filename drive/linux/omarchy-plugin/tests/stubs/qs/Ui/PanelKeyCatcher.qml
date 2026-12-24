import QtQuick

Item {
  property bool blocked: false
  property bool shiftHeld: false
  signal moveRequested(int dx, int dy)
  signal activateRequested(int modifiers)
  signal returnRequested()
  signal closeRequested()
  signal deleteRequested()
  signal tabRequested(int direction)
  signal textKey(string text, int modifiers)
}
