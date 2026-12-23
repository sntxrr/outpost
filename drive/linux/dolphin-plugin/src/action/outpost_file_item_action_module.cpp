#include "outpost_file_item_action_plugin.h"

#include <KPluginFactory>

using OutpostDrive::OutpostFileItemActionPlugin;

K_PLUGIN_CLASS_WITH_JSON(OutpostFileItemActionPlugin, "outpostdrivefileitemaction.json")

#include "outpost_file_item_action_module.moc"
