# Keep protocol model classes
-keep class com.phonecam.protocol.** { *; }

# Keep ZXing QR reader classes for release R8 builds
-keep class com.google.zxing.** { *; }
-dontwarn com.google.zxing.**

# Keep Android service / binder references
-keep class com.phonecam.service.PhoneCamService$LocalBinder { *; }
