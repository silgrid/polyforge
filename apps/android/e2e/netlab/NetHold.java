import android.content.Context;
import android.net.ConnectivityManager;
import android.net.EthernetNetworkSpecifier;
import android.net.Network;
import android.net.NetworkCapabilities;
import android.net.NetworkRequest;
import android.os.Looper;

/** Redroid test helper (app_process as root): keeps a second Ethernet network (eth1) up, like a phone keeps cellular up beside Wi-Fi. */
public class NetHold {
    public static void main(String[] a) throws Exception {
        Looper.prepareMainLooper();
        Object at = Class.forName("android.app.ActivityThread").getMethod("systemMain").invoke(null);
        Context ctx = (Context) at.getClass().getMethod("getSystemContext").invoke(at);
        ConnectivityManager cm = ctx.getSystemService(ConnectivityManager.class);
        NetworkRequest req = new NetworkRequest.Builder().addTransportType(NetworkCapabilities.TRANSPORT_ETHERNET)
            .setNetworkSpecifier(new EthernetNetworkSpecifier(a.length > 0 ? a[0] : "eth1")).build();
        cm.requestNetwork(req, new ConnectivityManager.NetworkCallback() {
            @Override public void onAvailable(Network n) { System.out.println("available " + n); }
            @Override public void onLost(Network n) { System.out.println("lost " + n); }
        });
        System.out.println("holding");
        Looper.loop();
    }
}
