package vn.vju.nhakinh;

import android.app.Activity;
import android.app.AlertDialog;
import android.content.ContentValues;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.ApplicationInfo;
import android.graphics.Color;
import android.net.Uri;
import android.net.http.SslError;
import android.os.Bundle;
import android.provider.MediaStore;
import android.text.InputType;
import android.util.Base64;
import android.view.ViewGroup;
import android.webkit.JavascriptInterface;
import android.webkit.SslErrorHandler;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceError;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.EditText;
import android.widget.FrameLayout;
import android.widget.Toast;

import java.io.OutputStream;
import java.net.URI;

/**
 * Vỏ Android cho app điều hành nhà kính: một WebView mở trang /m/ của máy chủ (cùng đăng nhập, phân quyền, SSE, lệnh có ack).
 * Không chứa mật khẩu hay khóa nào; chứng chỉ CA công khai được cấu hình trong res/xml/network_security_config.xml.
 */
public class MainActivity extends Activity {
    private static final String PREFS = "ghs";
    private static final String KEY_URL = "server";
    private static final int MAX_SAVE_BYTES = 8 * 1024 * 1024;

    private WebView web;
    private String server; // gốc, ví dụ https://192.168.1.101:3443
    private boolean errorShown;

    @Override
    protected void onCreate(Bundle state) {
        super.onCreate(state);
        getWindow().setStatusBarColor(Color.parseColor("#197653"));
        web = new WebView(this);
        web.setLayoutParams(new FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
        setContentView(web);

        if ((getApplicationInfo().flags & ApplicationInfo.FLAG_DEBUGGABLE) != 0) WebView.setWebContentsDebuggingEnabled(true);

        WebSettings s = web.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true);
        s.setAllowFileAccess(false);
        s.setAllowContentAccess(false);
        s.setMixedContentMode(WebSettings.MIXED_CONTENT_NEVER_ALLOW);
        s.setUserAgentString(s.getUserAgentString() + " GhsAndroid/1.0");

        web.addJavascriptInterface(new Bridge(), "GhsAndroid");
        web.setWebChromeClient(new WebChromeClient());
        web.setWebViewClient(new WebViewClient() {
            @Override
            public boolean shouldOverrideUrlLoading(WebView v, WebResourceRequest r) {
                Uri u = r.getUrl();
                if (server != null && sameOrigin(u.toString())) return false;
                try { startActivity(new Intent(Intent.ACTION_VIEW, u)); } catch (Exception ignored) { }
                return true;
            }

            @Override
            public void onPageStarted(WebView v, String url, android.graphics.Bitmap icon) {
                errorShown = false;
            }

            @Override
            public void onReceivedError(WebView v, WebResourceRequest r, WebResourceError e) {
                if (r.isForMainFrame()) showError("Không mở được trang: " + e.getDescription());
            }

            @Override
            public void onReceivedSslError(WebView v, SslErrorHandler h, SslError e) {
                h.cancel(); // không bao giờ bỏ qua lỗi chứng chỉ
                showError("Chứng chỉ máy chủ không được tin cậy. Kiểm tra: địa chỉ IP có nằm trong chứng chỉ (setup-secure.js --host <IP>), và app được build với đúng ca.crt.");
            }
        });

        server = getSharedPreferences(PREFS, MODE_PRIVATE).getString(KEY_URL, null);
        if (server == null) askServer(false);
        else web.loadUrl(server + "/m/");
    }

    private boolean sameOrigin(String url) {
        try {
            URI a = URI.create(server), b = URI.create(url);
            return a.getScheme().equalsIgnoreCase(b.getScheme()) && a.getHost().equalsIgnoreCase(b.getHost()) && port(a) == port(b);
        } catch (Exception e) {
            return false;
        }
    }

    private static int port(URI u) {
        if (u.getPort() != -1) return u.getPort();
        return "https".equalsIgnoreCase(u.getScheme()) ? 443 : 80;
    }

    /** Chuẩn hóa chuỗi người dùng nhập thành gốc http(s)://host[:port]; trả null nếu không hợp lệ. */
    static String normalize(String in) {
        String t = in == null ? "" : in.trim();
        if (t.isEmpty()) return null;
        if (!t.matches("(?i)^https?://.*")) t = "https://" + t;
        try {
            URI u = URI.create(t);
            if (u.getHost() == null || u.getHost().isEmpty()) return null;
            return u.getScheme().toLowerCase() + "://" + u.getHost() + (u.getPort() != -1 ? ":" + u.getPort() : "");
        } catch (Exception e) {
            return null;
        }
    }

    private void askServer(boolean cancelable) {
        final EditText box = new EditText(this);
        box.setInputType(InputType.TYPE_TEXT_VARIATION_URI);
        box.setSingleLine(true);
        box.setHint("https://192.168.1.101:3443");
        if (server != null) box.setText(server);
        AlertDialog.Builder b = new AlertDialog.Builder(this)
                .setTitle("Địa chỉ máy chủ")
                .setMessage("Nhập địa chỉ máy tính đang chạy ứng dụng nhà kính (cùng Wi-Fi), ví dụ https://192.168.1.101:3443")
                .setView(box)
                .setCancelable(cancelable)
                .setPositiveButton("Kết nối", null);
        if (cancelable) b.setNegativeButton("Hủy", null);
        final AlertDialog d = b.create();
        d.setOnShowListener(x -> d.getButton(AlertDialog.BUTTON_POSITIVE).setOnClickListener(v -> {
            String n = normalize(box.getText().toString());
            if (n == null) {
                box.setError("Địa chỉ không hợp lệ");
                return;
            }
            server = n;
            getSharedPreferences(PREFS, MODE_PRIVATE).edit().putString(KEY_URL, n).apply();
            d.dismiss();
            web.loadUrl(n + "/m/");
        }));
        d.show();
    }

    private void showError(String msg) {
        if (errorShown || isFinishing()) return;
        errorShown = true;
        new AlertDialog.Builder(this)
                .setTitle("Không kết nối được")
                .setMessage(msg + "\n\nMáy chủ: " + server)
                .setPositiveButton("Thử lại", (d, w) -> web.loadUrl(server + "/m/"))
                .setNeutralButton("Đổi máy chủ", (d, w) -> askServer(true))
                .setNegativeButton("Đóng", null)
                .show();
    }

    @Override
    public void onBackPressed() {
        if (web.canGoBack()) web.goBack();
        else super.onBackPressed();
    }

    @Override
    protected void onDestroy() {
        if (web != null) {
            web.removeJavascriptInterface("GhsAndroid");
            web.destroy();
        }
        super.onDestroy();
    }

    /** Cầu cho trang /m/: lưu tệp xuất (WebView không tải được blob:) và đổi máy chủ. */
    private class Bridge {
        @JavascriptInterface
        public boolean isApp() {
            return true;
        }

        @JavascriptInterface
        public void changeServer() {
            runOnUiThread(() -> askServer(true));
        }

        @JavascriptInterface
        public void save(String name, String mime, String base64) {
            runOnUiThread(() -> {
                try {
                    if (base64 == null || base64.length() > MAX_SAVE_BYTES * 4L / 3) throw new IllegalArgumentException("tệp quá lớn");
                    String safe = name == null ? "du-lieu" : name.replaceAll("[^A-Za-z0-9._-]", "_");
                    byte[] data = Base64.decode(base64, Base64.DEFAULT);
                    ContentValues v = new ContentValues();
                    v.put(MediaStore.Downloads.DISPLAY_NAME, safe);
                    v.put(MediaStore.Downloads.MIME_TYPE, mime == null ? "application/octet-stream" : mime);
                    v.put(MediaStore.Downloads.RELATIVE_PATH, "Download/NhaKinh");
                    Uri uri = getContentResolver().insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, v);
                    if (uri == null) throw new IllegalStateException("không tạo được tệp");
                    try (OutputStream o = getContentResolver().openOutputStream(uri)) {
                        o.write(data);
                    }
                    Toast.makeText(MainActivity.this, "Đã lưu vào Download/NhaKinh/" + safe, Toast.LENGTH_LONG).show();
                } catch (Exception e) {
                    Toast.makeText(MainActivity.this, "Không lưu được: " + e.getMessage(), Toast.LENGTH_LONG).show();
                }
            });
        }
    }
}
