package com.webdcc.android.qa;
import android.service.notification.*;import android.app.Notification;import android.util.AtomicFile;import org.json.*;import java.util.*;import java.io.*;
public class NoticeListener extends NotificationListenerService {
 private static NoticeListener instance;private static final ArrayList<JSONObject> history=new ArrayList<>();
 public void onListenerConnected(){instance=this;persist();}public void onListenerDisconnected(){instance=null;persist();}
 private static JSONObject encode(StatusBarNotification s)throws Exception{Notification n=s.getNotification();return new JSONObject().put("id",s.getId()).put("tag",s.getTag()).put("postTime",s.getPostTime()).put("channel",n.getChannelId()).put("title",n.extras.getCharSequence(Notification.EXTRA_TITLE,"").toString()).put("text",n.extras.getCharSequence(Notification.EXTRA_TEXT,"").toString()).put("eventSeq",n.extras.getLong("webdcc_event_seq",-1));}
 public void onNotificationPosted(StatusBarNotification s){if(!s.getPackageName().equals("com.webdcc.android"))return;try{synchronized(history){history.add(encode(s));while(history.size()>500)history.remove(0);}}catch(Exception e){}persist();}
 public void onNotificationRemoved(StatusBarNotification s){if(s.getPackageName().equals("com.webdcc.android"))persist();}
 private void persist(){AtomicFile f=new AtomicFile(new File(getFilesDir(),"notifications.json"));FileOutputStream out=null;try{out=f.startWrite();out.write(snapshot().toString().getBytes("UTF-8"));f.finishWrite(out);}catch(Exception e){if(out!=null)f.failWrite(out);}}
 public static JSONObject snapshot()throws Exception{JSONArray active=new JSONArray(),past=new JSONArray();if(instance!=null)for(StatusBarNotification s:instance.getActiveNotifications())if(s.getPackageName().equals("com.webdcc.android"))active.put(encode(s));synchronized(history){for(JSONObject o:history)past.put(o);}return new JSONObject().put("connected",instance!=null).put("active",active).put("history",past);}
}
