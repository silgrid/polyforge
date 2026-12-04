import android.net.Network;
import android.os.IBinder;
import java.lang.reflect.Method;

/** Redroid test helper (run with app_process as root): report a network's connectivity to make NetworkMonitor re-evaluate it. */
public class NetTool {
    public static void main(String[] a) throws Exception {
        Class<?> sm = Class.forName("android.os.ServiceManager");
        IBinder b = (IBinder) sm.getMethod("getService", String.class).invoke(null, "connectivity");
        Class<?> stub = Class.forName("android.net.IConnectivityManager$Stub");
        Object cm = stub.getMethod("asInterface", IBinder.class).invoke(null, b);
        if (a[0].equals("report")) {
            Network n = (Network) Network.class.getDeclaredConstructor(int.class).newInstance(Integer.parseInt(a[1]));
            Method m = cm.getClass().getMethod("reportNetworkConnectivity", Network.class, boolean.class);
            m.invoke(cm, n, Boolean.parseBoolean(a[2]));
            System.out.println("reported " + a[1] + " " + a[2]);
        } else if (a[0].equals("default")) {
            Object n = cm.getClass().getMethod("getActiveNetwork").invoke(cm);
            System.out.println("default " + n);
        }
    }
}
