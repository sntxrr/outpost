#include "outpost_overlay_plugin.h"

namespace OutpostDrive {

class OutpostOverlayPluginModule final : public OutpostOverlayPlugin
{
    Q_OBJECT
    Q_PLUGIN_METADATA(IID "org.kde.overlayicon.outpostdrive" FILE "outpostdriveoverlayplugin.json")

public:
    explicit OutpostOverlayPluginModule(QObject *parent = nullptr)
        : OutpostOverlayPlugin(parent)
    {
    }
};

} // namespace OutpostDrive

#include "outpost_overlay_plugin_module.moc"
