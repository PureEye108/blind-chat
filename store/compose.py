"""Turn raw phone screenshots into captioned Play Store images and the feature graphic."""
from PIL import Image, ImageDraw, ImageFont, ImageFilter
F="/usr/share/fonts/opentype/inter/"
big=ImageFont.truetype(F+"InterDisplay-Bold.otf",78); small=ImageFont.truetype(F+"Inter-Medium.otf",40)
INK=(12,13,15); TXT=(236,232,225); MUT=(160,156,148); AMB=(242,180,65)
shots=[("1-welcome","No phone. No photos.","Just a nickname and a password."),
       ("3-chat","Say how you really feel.","Messages are locked on your device."),
       ("2-home","Talk, date, or call by ID.","Three ways to meet, all private."),
       ("4-avatar","Be a character, not a face.","Pick an avatar or build your own."),
       ("5-date","Words first. Faces never.","Date mode for adults, 18+ only.")]
def rounded(im,r):
    m=Image.new("L",im.size,0); ImageDraw.Draw(m).rounded_rectangle([0,0,im.size[0]-1,im.size[1]-1],r,fill=255); im.putalpha(m); return im
for i,(f,t,s) in enumerate(shots,1):
    c=Image.new("RGB",(1080,1920),INK); d=ImageDraw.Draw(c)
    d.text((540,150),t,font=big,fill=TXT,anchor="mm"); d.text((540,240),s,font=small,fill=MUT,anchor="mm")
    d.rounded_rectangle([470,286,610,292],3,fill=AMB)
    sc=Image.open(f"raw/{f}.png").convert("RGB").resize((846,1504),Image.LANCZOS)
    sh=Image.new("RGBA",(926,1584),(0,0,0,0)); ImageDraw.Draw(sh).rounded_rectangle([40,40,886,1544],56,fill=(0,0,0,170)); sh=sh.filter(ImageFilter.GaussianBlur(24))
    c.paste(sh,(77,330),sh)
    fr=rounded(sc.convert("RGBA"),52); c.paste(fr,(117,360),fr)
    d.rounded_rectangle([116,359,963,1864],52,outline=(48,52,58),width=3)
    c.save(f"play/screenshot-{i}.png")
fg=Image.new("RGB",(1024,500),INK); d=ImageDraw.Draw(fg)
ic=Image.open("/home/claude/blind-chat/web/icon-512.png").convert("RGBA").resize((220,220),Image.LANCZOS); fg.paste(ic,(70,140),ic)
d.text((340,190),"Blind Chat",font=ImageFont.truetype(F+"InterDisplay-Bold.otf",84),fill=TXT,anchor="lm")
d.text((342,275),"Talk to a stranger. Then it disappears.",font=ImageFont.truetype(F+"Inter-Medium.otf",34),fill=MUT,anchor="lm")
d.text((342,330),"No phone · No photos · Nothing kept",font=ImageFont.truetype(F+"Inter-SemiBold.otf",28),fill=AMB,anchor="lm")
fg.save("play/feature-graphic.png")
Image.open("/home/claude/blind-chat/web/icon-512.png").convert("RGB").save("play/icon-512.png")
