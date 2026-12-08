# R8 rules of the v3 app (release builds, minifyEnabled in build.gradle).
#
# Capacitor's bridge works by reflection throughout: it reads @CapacitorPlugin, @Permission,
# @PluginMethod and the callback annotations at run time and calls plugin methods by name. Its own
# rules (consumerProguardFiles of @capacitor/android) keep the plugin subclasses, but not the bridge:
# R8 then sees no implementation of the annotation interfaces (Java creates them at run time) and
# removes the code that reads them; the permission states of every plugin came back empty, so the
# scanner never got the camera (review of web-of-trust#595). So the whole bridge, its annotation
# types and the annotations themselves stay as they are; the plugins and the app's own code are
# still shrunk.
-keepattributes *Annotation*,Signature,InnerClasses,EnclosingMethod
-keep class com.getcapacitor.** { *; }
-keep interface com.getcapacitor.** { *; }
