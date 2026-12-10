import {
  PrescriptionRepository,
  PrescriptionRecord,
  PrescriptionItemRecord,
} from './prescription-repository.js';
import type { TimelineEventRecord } from '../timeline/timeline-repository.js';

export {
  PrescriptionRecord,
  PrescriptionItemRecord,
  TimelineEventRecord as MedicalTimelineEvent,
};

export class PrescriptionService {
  constructor(private readonly prescriptionRepository: PrescriptionRepository) {}

  /**
   * Retrieves verified prescriptions for the authenticated patient profile.
   */
  async getPrescription(
    patientProfileId: string,
    prescriptionId: string
  ): Promise<{ prescription: PrescriptionRecord; items: PrescriptionItemRecord[] }> {
    const result = await this.prescriptionRepository.findById(prescriptionId, patientProfileId);
    if (!result) {
      throw new Error('Prescription not found');
    }
    return result;
  }

  /**
   * Retrieves verified timeline events for the authenticated patient profile.
   */
  async getTimelineEvents(patientProfileId: string): Promise<TimelineEventRecord[]> {
    return this.prescriptionRepository.listTimelineEvents(patientProfileId);
  }
}
