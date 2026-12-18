package app.nfprogress.tracker;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertNotNull;

import android.content.ComponentName;
import android.content.Context;
import android.content.Intent;
import androidx.test.ext.junit.runners.AndroidJUnit4;
import androidx.test.platform.app.InstrumentationRegistry;
import org.junit.Test;
import org.junit.runner.RunWith;

@RunWith(AndroidJUnit4.class)
public class LauncherTest {

    @Test
    public void installedPackageOpensMainActivity() {
        Context app = InstrumentationRegistry.getInstrumentation().getTargetContext();
        assertEquals("app.nfprogress.tracker", app.getPackageName());

        Intent launch = app.getPackageManager().getLaunchIntentForPackage(app.getPackageName());
        assertNotNull(launch);
        assertEquals(new ComponentName(app, MainActivity.class), launch.getComponent());
    }
}
