export type ProfileData = {
  id: string;

  first_name: string | null;
  last_name: string | null;

  created_at: string;
  updated_at: string;
};

export type UpdateProfileData = {
  first_name: string;
  last_name: string;
};