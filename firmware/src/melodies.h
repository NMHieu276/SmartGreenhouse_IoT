#pragma once
struct Note { int freq; int ms; };

const Note SONG_HBD[] = {
  {262,250},{262,150},{294,400},{262,400},{349,400},{330,700},
  {262,250},{262,150},{294,400},{262,400},{392,400},{349,700}
};
const Note SONG_TWINKLE[] = {
  {262,300},{262,300},{392,300},{392,300},{440,300},{440,300},{392,600},
  {349,300},{349,300},{330,300},{330,300},{294,300},{294,300},{262,600}
};
const Note SONG_JINGLE[] = {
  {330,250},{330,250},{330,500},{330,250},{330,250},{330,500},
  {330,250},{392,250},{262,350},{294,150},{330,700}
};
const Note SONG_BEEP[] = {{1047, 120}, {1319, 160}};

struct SongDef { const char *name; const Note *notes; int len; };
const SongDef SONGS[] = {
  {"Happy Birthday", SONG_HBD, sizeof(SONG_HBD)/sizeof(Note)},
  {"Twinkle Twinkle", SONG_TWINKLE, sizeof(SONG_TWINKLE)/sizeof(Note)},
  {"Jingle Bells", SONG_JINGLE, sizeof(SONG_JINGLE)/sizeof(Note)},
  {"Bip", SONG_BEEP, sizeof(SONG_BEEP)/sizeof(Note)},
};
const int SONG_COUNT = sizeof(SONGS)/sizeof(SongDef);
