# R8 rules of the v3 app (release builds, minifyEnabled in build.gradle).
#
# Capacitor ships its own rules (consumerProguardFiles of @capacitor/android): every subclass of
# com.getcapacitor.Plugin is kept whole, with its annotated methods, so the bridge finds the npm plugins
# and the app's own (BiometricKeystorePlugin, ScreenProtectionPlugin, AppSettingsPlugin) by name. The
# default rules keep @JavascriptInterface methods, through which the web view talks to the bridge.

# The activity's base class keeps its name: scripts/check-native-artifact.sh finds the bridge by it
# (positive control), and the bridge's lifecycle hooks live there.
-keep class com.getcapacitor.BridgeActivity { *; }
